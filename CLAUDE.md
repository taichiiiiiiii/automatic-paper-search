# CLAUDE.md — PaperPilot 実装ガイド

本ファイルは **Claude Code** がこのプロジェクトで作業するときの指示書で、実装・レビュー・commit/push の承認境界の唯一の正本。Codex CLI・Qwen 向けだった `AGENTS.md`・`PAPERPILOT_PROFILE.md`・`docs/QWEN_IMPLEMENTER.md`・`.codex/` は 2026-10-11 に削除し、残すべき規約はここ（下の「絶対ルール」17〜19）に移した。

> 本文は必要なタスクでのみ参照する。人手監査・科学的根拠・公開承認の gate と、下の「絶対ルール」は省略しない。

設計書は [`docs/design/`](docs/design/)、移行の記録は [`docs/migration/`](docs/migration/)。

---

## 本番の状態（P5 切替済み）

- P5 の切替（Python から TypeScript への移行と `p5/consolidate` の `develop` への取り込み、PR #436）は 2026-10-09 に済んだ。本番は Cloudflare Pages（`apps/web` の静的書き出し）と、Cloudflare Workers Builds が `develop` の `apps/api` から自動 deploy する Worker `paperpilot-themes` で動いている。旧 Worker `worker/`・ルートの `wrangler.jsonc`・Python 一式（`paperpilot/`・`pyproject.toml`・`uv.lock`・Docker）・`tools/`・`.github/scripts/` と Python の workflow は削除済み。切り替えの実施記録は [`docs/migration/p5-runbook.md`](docs/migration/p5-runbook.md)。
- develop にまだ無いテーマの本番の公開は、Cloudflare の Publisher の運用者の仕事（`prod-publish`）が develop に App の commit を足し、`pages.yml` が配る（2026-12-29 から。最初は Federated Learning）。**フォームからの新しいテーマの依頼は、2026-12-31 23:34 JST から全部 Cloudflare で作る**（KV `theme_route` = `{"v":1,"mode":"cloudflare"}`。オーナーの承認済み。#1108）。Workflow が同じ公開の仕事を呼び、develop に App の commit を足して `pages.yml` が配る。失敗したときの引き継ぎと、公開の後の拡張版は GitHub Actions（`theme-on-demand.yml`）。
- 本番の値: Cloudflare Pages のプロジェクトは `paperpilot`、公開 origin は `https://paperpilot.pages.dev`（2026-10-09 確定）。本番ブランチは `production`（プロジェクト設定と照合済み）。値は `packages/core/src/site/config.ts` と `pages-release.yml`・`pages-rollback.yml` の env の 3 か所で揃える。

---

## プロジェクト概要

- **目的:** AI/ML 論文を arXiv / Semantic Scholar / OpenAlex から集め、品質シグナルで絞り込み、**系譜（家系図）として見せる**。
- **主な出力:** 14 学会・43,555 本の横断検索と学会別カタログ（静的サイト）。系譜は品質 manifest で fail closed する。表示対象のテーマ・学会の件数と tier は公開中の `lineage-quality-v1.json`（作り直しのたびに as_of が進む）を正本とする。サイトのフォームからテーマを投稿できる（`apps/api` → Cloudflare の Workflow と Container で生成・検査 → develop に App の commit → `pages.yml` が公開。Cloudflare で作れないときは `theme-on-demand.yml` → 候補を作る → 最新 `develop` へ CAS で promote → その exact SHA を公開）。補助出力として CSV / JSON / Slack も残す。
- **公開先:** 移行後は Cloudflare Pages（静的書き出し）と Cloudflare Workers（API）。旧 GitHub Pages は転送ページ（`legacy/redirect/`）になる。
- **対象ユーザー:** AI/ML 研究者、R&D エンジニア、独立リサーチャー。
- **運用コスト目標:** ¥0 が基本（LLM の有料枠と独自ドメインだけが任意の費用）。
- **差別化:** OSS、YAML 設定、日本語対応、品質シグナルの統合スコア、**LLM による引用関係の意味分類**（`supersedes` / `successor` / `extends` / `ablation` / `baseline_only` / `contrasts` / `unrelated`）。

---

## 環境と道具

- **Node 22 以上**（`package.json` の `engines`。jsdom・wrangler 4 が要求。**CI は Node 24**。共通 action `./.github/actions/setup-pnpm` の `node-version: "24"`、#812）。ホストが Node 20 なら `npx --yes -p node@22 node -e 'console.log(process.execPath)'` で得た Node 22 を PATH の先頭に置く。
- **pnpm 10.34.6**（`packageManager` で固定）。corepack が使えない環境では `npx --yes pnpm@10.34.6 …`。
- **Biome**（lint・format）、**Vitest**（テスト）、**tsx**（CLI 実行）、**TypeScript 5.9**。
- Python・uv・Docker はもう使わない。

```bash
pnpm install --frozen-lockfile
pnpm exec biome check .                 # lint（error は 0 にする。warning/info は可）
pnpm -r typecheck                       # 全パッケージの型検査
pnpm -r test                            # 全テスト（Vitest）
pnpm --filter @paperpilot/web build     # 静的書き出し → apps/web/out
pnpm exec tsx apps/pipeline/src/release/cli.ts validate bundle apps/web/out
```

- テスト件数（`feat/ts-migration` 時点、2026-10-07）: core 1,845、api 214、web 887、pipeline 2,633。このブランチでは変わり得るので、報告は実行結果の数字を使う。
- `apps/web` の契約テストの一部は `apps/web/out` を読む。先に web build をしないと skip になる（`tests.yml` も build → test の順）。
- `pnpm -r test` の出力はログファイルに書いてから `Test Files|Tests` を grep する。`head` で切ると各パッケージの集計が消える。
- カバレッジ計測の道具（`@vitest/coverage-v8` など）はまだ入っていない。入れるなら依存追加の承認を取る。

---

## フォルダ構成

```
automatic-paper-search/
├── CLAUDE.md / README.md / CHANGELOG.md
├── package.json / pnpm-workspace.yaml / pnpm-lock.yaml / tsconfig.base.json / biome.json
├── .lighthouserc.json                       # staticDistDir: ./apps/web/out
├── apps/
│   ├── accounts/                          # アカウントの D1 の表とデータの層（設計 58。未配備、どの Worker からも使わない）
│   ├── web/        # Next.js 静的書き出し（Cloudflare Pages）。app/・components/・lib/・scripts/・static/・test/
│   ├── api/        # Hono on Cloudflare Workers。src/{app,index,config}.ts、routes/、lib/、durable/quota-object.ts
│   │               # wrangler.jsonc（本番 paperpilot-themes）、wrangler.preview.jsonc（プレビュー、dry-run）
│   └── pipeline/   # Node の収集・生成・公開道具
│       └── src/
│           ├── collect/      # Stage 0〜4（stages/）、sources/、signals/、exporters/、llm/、state/、runner.ts、cli.ts
│           ├── conference/   # 学会収集器 acl/・arxiv/・cvf/・openreview/、scaffold/、watch/、shared/
│           ├── catalog/      # buildSummary（summary.csv）、buildPages（papers.json・conferences.json）
│           ├── lineage/      # conference/・theme/・classify/・llm/・quality/・contract/・unarxive/
│           ├── release/      # cli.ts（promote・package・commit-push・validate・marker・cf-*・gh-record・no-skip-gate）
│           │                 # derived/（searchIndex・identityLite）、dataMove/、cloudflare/、github/、git/
│           ├── parity/       # 比較ツール（compare-trees）
│           └── shared/       # lock・CLI 共通（isMain）
├── packages/
│   └── core/       # 共有のデータ形式・zod スキーマ・layout 切替・slug・identity・paths・Python 互換関数（pycompat/）・site 設定
├── schemas/        # JSON Schema（正本）
├── data/
│   ├── published/  # サイトが配信する JSON（conferences.json、search-index-v2.json、<conf>/、themes/ …）
│   ├── state/      # seen_ids.json、seen_ids.daily.json、run_history.jsonl、lineage-cache/
│   ├── inputs/     # 収集器の CSV/JSON（<conf>/、daily/、papers_YYYY-MM-DD.*）
│   └── config/     # config.yaml、config.daily-watch.yaml、denylist・allowlist・alias、.env.example
│                   # conference-copy/<slug>.json（scaffold CLI が作る、1 slug = 1 ファイル）
├── legacy/redirect/   # 旧 GitHub Pages 用の転送サイト（legacy-redirects.yml が公開）
├── docs/              # design/（40〜45）、migration/（p5-runbook・safety-contracts）。配信はしない
└── .github/
    ├── workflows/     # Node の workflow 27 本（下の表。使い捨ての stage0-s2-probe・pacer-measure を含む）
    └── actions/setup-pnpm/   # Node 24 + corepack + frozen install の共通 action（CI 用。ローカルは Node 22 以上）
```

- データの置き場所はコードに直書きしない。`packages/core/src/layout/index.ts` の `layoutFor()` / `relLayout()` を使う（`LAYOUT_MODE` はこのブランチで `"p5"`）。
- `legacy/gh-pages-site/`（旧サイトの凍結コピー）は別作業で削除される予定。新しいコードから読まない。

---

## 実装ルール

### エージェント動作の基本方針

- 実装・レビューは Claude Code の `/code-review` を使う。bounded な実装は `/code-review medium`、security・provenance・schema・migration・publication-risk は `/code-review high`。`ultra` は通常使わない。
- 独立した調査・レビューは `Agent` ツールでサブエージェントに並列で任せてよい。共有の生成物・manifest・lockfile の更新は owner が直列に行う。
- workflow の dispatch、通知、Cloudflare / GitHub Pages への公開、Worker のデプロイ、KV への書き込み、secret・設定の変更、`develop` への push・merge は、ユーザーの明示承認の後だけ行う。

### 設計原則

- **Open/Closed:** 新しい Source / Signal / Exporter / LLM provider は、既存のインターフェース（`Source`・`Signal`/`BaseSignal`・`Exporter`・`LLMProvider`）を実装して足す。既存の実装は書き換えない。
- **Fail-Safe:** 外部 API の障害時はその部品を飛ばしてパイプラインを続ける。ただし失敗は必ず記録する（run_history・`--fail-on-errors`）。黙って空データにしない。
- **設定駆動:** キーワード・カテゴリ・重み・出力先は `data/config/config.yaml` で決める。
- **冪等性:** 同じ config で 2 回実行しても `seen_ids` で差分管理され、出力が重複しない。
- **秘匿分離:** API キーは環境変数（`.env` または GitHub / Cloudflare の secrets）だけ。`config.yaml` やソースに書かない。
- **1 ファイル 1 責務。** 公開 API には「なぜ」と使い方のコメントを書く。型は `strict` のまま通す（`any` で逃げない）。
- **CLI は `isMain()` で守る。** import しただけで通信や書き込みが走らないようにする（`apps/pipeline/src/shared/cli/isMain.ts`）。引数は strict に解析し、知らないフラグは exit 2。

### HTTP とエラー処理

- 収集側の HTTP は `apps/pipeline/src/collect/http/requestWithRetry.ts` を通す。429 は指数待機（2 秒から倍、上限 30 秒、最大 3 回）、5xx は 3 秒固定で最大 2 回、タイムアウトは 1 回だけ再試行。全体の期限で合計時間を抑える。
- 失敗した件は WARNING を出して飛ばし、パイプライン全体は続ける。失敗は run_history に残す。
- `fetch` は注入できる形にする（テストでモックするため）。`AbortSignal.timeout` で実際に中断する。

### 環境変数

ハードコードは禁止。ローカルでは `data/config/.env`（git 管理外。雛形は `data/config/.env.example`）に書く。`collect/config/load.ts` が `--config` と同じディレクトリから読む。

```
PAPERPILOT_GITHUB_TOKEN      # GitHub API のレート制限緩和
PAPERPILOT_S2_API_KEY        # Semantic Scholar
PAPERPILOT_OPENALEX_API_KEY  # OpenAlex の API キー（Authorization: Bearer で送る。無ければ鍵なし。接頭辞なしの OPENALEX_API_KEY も可）
PAPERPILOT_OPENALEX_EMAIL    # 連絡先（Crossref・arXiv・DBLP の mailto。OpenAlex には送らない。テーマの家系図の CLI は PAPERPILOT_CONTACT_EMAIL を優先）
PAPERPILOT_GEMINI_API_KEY    # Gemini
PAPERPILOT_CLAUDE_API_KEY    # Claude
PAPERPILOT_GROQ_API_KEY      # Groq（系譜の関係分類）
PAPERPILOT_SLACK_WEBHOOK_URL # Slack 通知
PAPERPILOT_CONTACT_EMAIL     # テーマの家系図の CLI の連絡先（arXiv HTML の User-Agent・Crossref の mailto・DBLP）。PAPERPILOT_OPENALEX_EMAIL より優先
PAPERPILOT_LINEAGE_LLM       # 家系図を LLM で作るか、API の証拠だけにするか（on | off。未設定はテーマが off、会議版が on）
PAPERPILOT_PACER_URL         # 全体の Pacer（#742）の Worker の URL。TOKEN と両方あれば有効（https であること）
PAPERPILOT_PACER_TOKEN       # 全体の Pacer のトークン（workflow は secret から生成の step にだけ渡す）
PAPERPILOT_PACER_LANE        # quick は theme-on-demand の最初のビルド（新規の分野か公開済みテーマの再依頼）が使う枠。quick 以外はすべて background
PAPERPILOT_ARXIV_HTML        # arXiv HTML の引用文（on で有効。既定 off）
PAPERPILOT_ARXIV_HTML_MAX_FETCHES # arXiv HTML の 1 実行の取得上限（正の整数。既定 40）
PAPERPILOT_CROSSREF_REFERENCES   # Crossref の参考文献リスト（on で有効。既定 off。テーマの CLI だけ）
PAPERPILOT_DBLP_VENUES       # DBLP SPARQL による venue の訂正（on で有効。既定 off。テーマの CLI だけ）
PAPERPILOT_S2_DESCENDANT_SEARCH  # S2 の子孫検索（on で有効。既定 off。テーマの CLI だけ）
PAPERPILOT_S2_MAX_ATTEMPTS   # S2 の 1 要求あたりの再試行回数（1..20。未設定は鍵なし 6、鍵ありの 429 再試行は 12）
```

- Email（SMTP）は TS 版では対応しない。`output.email.enabled: true` の run は `export:email:` として記録され失敗扱いになる（TS 版の既知の制限）。出荷済みの config はどちらも無効。
- Stage 3（embedding）も TS 版では対応しない。有効にすると `stage3:` として記録して続行する。
- workflow が pipeline に渡す `PAPERPILOT_*` は `data/config/.env.example` に揃えてあり、契約テスト `apps/pipeline/test/workflows/envExampleWorkflowVars.test.ts` が固定する（release の step ローカル値 3 つだけ許可リスト）。`PAPERPILOT_CONTACT_EMAIL` と家系図のスイッチ群（`LINEAGE_LLM`・`PACER_*`・`ARXIV_HTML*`・`CROSSREF_REFERENCES`・`DBLP_VENUES`・`S2_DESCENDANT_SEARCH`・`S2_MAX_ATTEMPTS`）は `process.env` からだけ読む。`loadEnv()` は `.env` を `process.env` に書き込まないので、ローカルではシェル側に立てる

---

## 開発ワークフロー（プランレビュー → TDD → レビュー）

**この順序を守る。** 手戻りのコストは実装後ほど大きい。

### フェーズ 0: 調査

`gh search repos` / `gh search code` → Context7 でライブラリの docs → npm レジストリ → 最後に Exa。既存実装で 8 割以上まかなえるなら再利用を優先する。新しい依存の追加はユーザー承認が要る。

### フェーズ 1: プラン作成

TodoWrite でタスクを分け、必要なら `Agent`（`Plan`）や `EnterPlanMode` でユーザーと合意する。変更ファイルと行数の見積もり、テスト計画（RED/GREEN、モックの方針）、依存とリスクを書く。

### フェーズ 1.5: プランレビュー（着手前に必須）

コードを書く前にプランを並列レビューする。

| 観点 | 手段 |
|---|---|
| 設計の整合性・拡張性、既存パターンの遵守 | `Agent`（`general-purpose`） |
| 似た機能・重複の確認、再利用できる箇所 | `Agent`（`Explore`） |
| secrets・injection・公開リスク | `/security-review`、またはセキュリティ観点を明示した `Agent` |

確認する 10 項目:
1. 絶対ルールに反していないか
2. Stage の入出力の型を崩していないか
3. スコアの正規化式・重みを無断で変えていないか
4. API キーが環境変数に分離されているか
5. プラグインは既存インターフェースの実装になっているか
6. 外部 API 障害時に続行できる設計か（失敗は記録されるか）
7. テスト計画の粒度・モックの方針
8. CLAUDE.md・設計書・README を同時に更新する計画か
9. 既存実装との重複を確認したか
10. PR 1 本で終わるか、分けるべきか

CRITICAL / HIGH はプランを直して再レビュー。MEDIUM は注記して着手。LOW は後段で拾う。最後にユーザーに「GO / 作り直し / 縮小」を聞く。

### フェーズ 2: TDD 実装

1. **RED** — `apps/<app>/test/…` または `packages/core/test/…` に先にテストを書き、失敗を確かめる
2. **GREEN** — 最小の実装で通す
3. **REFACTOR** — 設計原則に沿って整える
4. 丸め・数値表記・並び順・時刻・正規表現は `packages/core/src/pycompat/` の関数を使う（公開データのバイト一致を保つため）

### フェーズ 3〜4: コードレビューと修正

```
/code-review medium        # bounded な実装
/code-review high          # security / provenance / schema / migration / publication-risk
/security-review           # secrets、injection、workflow、Worker、公開
```

CRITICAL / HIGH は commit 前に必ず直し、0 になるまで繰り返す。MEDIUM はできる範囲で直し、残りは報告。

### フェーズ 5: 報告、承認後の commit & push

差分・検証結果・skip・残リスクを先に報告する。ユーザーが commit / push を明示承認したときだけ、Conventional Commits で行う。

```bash
git commit -m "<type>(<scope>): <subject> (closes #N)"
git push
```

`type`: `feat` / `fix` / `refactor` / `docs` / `test` / `chore` / `perf` / `ci`

### フェーズ 6〜8: 最終確認・残項目・PR

公開リスクを含む変更は high effort で独立レビューする。残項目は報告だけにし、issue 作成・PR 作成・`develop` への merge はユーザー承認の後に行う。

### テストの方針

- **実 API を叩かない。** `fetch` を注入してモックする。LLM はキャッシュかモック。
- テストは `apps/*/test/`・`packages/core/test/` に置く。収集の e2e は `apps/pipeline/test/collect/cli.e2e.test.ts`（偽の fetch で配線全体を通す）。
- 生成済みのフィクスチャ（Python 時代の出力を含む）は消さない。期待値を手で書き換えるときは理由を書く。
- venue 検出率の境界テスト（95% 以上）は `apps/pipeline/test/collect/signals/venue.test.ts` の `test_detection_rate_above_95_percent`。

```bash
pnpm --filter @paperpilot/pipeline test                     # 1 パッケージ
pnpm --filter @paperpilot/pipeline exec vitest run test/collect/signals/venue.test.ts
```

---

## 各モジュールの仕様

### Paper（データモデル）

`apps/pipeline/src/collect/model/paper.ts` の `Paper`。全 Stage を流れる中心のデータ。必須項目（title・authors・abstract・url・published_date・source）、Stage 0 の任意項目（arxiv_id・doi・pdf_url・categories・comment）、Stage 2 の enrich 項目（venue・github・citation・author・keyword の各スコア）、`total_score`、Stage 4 の `llm_relevance`（1..5 または null）・`llm_summary_ja` などを持つ。フィールド名は Python 版と同じ（出力 CSV/JSON の互換のため）。

### スコアリング（変更禁止）

各シグナルを 0〜100 に正規化し、`weights` で重み付けした合計が `total_score`。実装は `collect/stages/metricScore.ts`、重みは `data/config/config.yaml` の `weights`。

| シグナル | 正規化式 | 既定の重み |
|---|---|---|
| follow | 著者完全一致=100 / 所属部分一致=50 / 不一致=0 | **3.5** |
| venue | Tier1=100 / Tier2=80 / Tier3=60 / Workshop=30 / 未査読=0 | **3.0** |
| embedding | cos 類似度 × 100（Stage 3 有効時のみ。TS 版は未対応） | **2.5** |
| github | `log(stars+1) / log(10001) × 100` | **2.0** |
| citation | `min(cites/day / saturation, 1) × 100`（sat=2.0） | **1.5** |
| author | `min(h_index / 50, 1) × 100` | **1.0** |
| keyword | `min(match_count / 3, 1) × 100` | **0.5** |

理論最大値: `100 × (3.5+3+2.5+2+1.5+1+0.5) = 1400`

### Stage フロー（変更禁止）

```
Stage 0: collect (並列)        → dedup                         collect/stages/collect.ts
Stage 1: rule_filter           → category ∧ since_date ∧ exclude_words ∧ ¬seen_ids   ruleFilter.ts
Stage 2: metric_score          → 各 signal.enrichBatch → total_score → top_n          metricScore.ts
(Stage 3: embedding)           → TS 版は未対応（有効にすると stage3 として記録）    embedding.ts
Stage 4: llm_rank              → provider.evaluateBatch → relevance 降順 → top_n     llmRank.ts
Export                         → CSV / JSON / Slack（Email は未対応）               collect/exporters/
State                          → seen_ids 保存 + run_history 追記                    collect/state/
```

統合は `collect/runner.ts`（`PipelineRunner`）、実行入口は `collect/cli.ts`。

### 可視化（家系図）の生成

```
data/inputs/<conf>/papers_YYYY-MM-DD.csv
  ├─ catalog/buildSummaryCli.ts      → data/inputs/<conf>/summary.csv（8 列 + 自動タグ）
  └─ catalog/buildPagesCli.ts        → data/published/<conf>/papers.json、conferences.json、要旨シャード
       ├─ release/derived/searchIndexCli.ts           → data/published/search-index-v2.json（+ search-paper-ids-v1/）
       ├─ lineage/conference/buildLineageCli.ts       → data/published/<conf>/lineage.json（S2 + LLM）
       └─ lineage/conference/buildConferenceLineageCli.ts → 同上（OpenAlex のみ、LLM 不要の無料版）

[テーマ文字列] → lineage/theme/cli.ts → data/published/themes/<slug>/lineage.json
                  lineage/theme/generateThemesManifestCli.ts → themes-manifest.json
                  lineage/theme/computeThemeQualityCli.ts    → 品質集計
品質: lineage/quality/{buildLineageQuality,auditLineageQuality}Cli.ts、lineage/theme/auditThemeSeedsCli.ts
```

関係の種別は `supersedes` / `successor` / `extends` / `ablation` / `baseline_only` / `contrasts` / `unrelated`（`unrelated` は辺から除く）。

### プラグイン追加手順

1. 該当するインターフェースを実装する: `collect/sources/source.ts` の `Source`、`collect/signals/signal.ts` の `BaseSignal`、`collect/exporters/exporter.ts` の `Exporter`、`collect/llm/provider.ts` の `LLMProvider`（実装は `lineage/llm/` に置く）
2. テストを先に書く（`fetch` を注入するモックの形は既存テストに合わせる）
3. 実装する
4. `collect/runner.ts` の `buildSources()` / `buildSignals()` / `buildExporters()`、LLM は `collect/runtime/llmProvider.ts` の `buildLlmProviderFromConfig()` に登録する
5. `data/config/config.yaml` と `data/config/.env.example` に設定を足す

手順の詳細は `.claude/skills/add-plugin/SKILL.md`。

---

## フロントエンド（`apps/web`）

- Next.js の静的書き出し（`output: export`）。ページ: `/`（検索トップ）、`/[conf]/`（学会カタログ）、`/[conf]/lineage/`、`/[conf]/paper-links/`、`/lineage/`（一論文の Focus View）、`/themes/`、`/how-it-works/`。
- `prebuild` が `scripts/copy-data.ts` で `data/published` を `public/` に写す。`postbuild` が `strip-nojs` → `csp-hash`（ページごとのハッシュ CSP）→ `redirects`（`out/_redirects`、旧 `.html` URL の 301）→ `sitemap`（`out/sitemap.xml`）を順に実行する。
- `out/_headers` は `frame-ancestors 'self'` だけ。script の CSP はページの meta に入る。インラインスクリプトを足すときはハッシュが付くことをテストで確かめる。
- 公開 origin・API の URL（`API_BASE`）・パスの接頭辞は `packages/core/src/site/config.ts` の 1 か所だけで決める。
- テーマ投稿フォーム: `components/themes/ThemeRequestForm.tsx`、`lib/themes-request.ts`。API が止まっていれば `paused`、空打ちモードなら `dry_run` を表示する。API が無いときは GitHub Issue へ逃がす（degraded mode）。
- 見た目は旧サイトのトークン（色・文字・余白）を引き継ぐ。生の色リテラルを書かない。モバイル 320/375px で横はみ出し 0、開閉ボタンは `aria-expanded`、件数は `aria-live` を保つ。
- ローカル確認: `pnpm --filter @paperpilot/web dev`、または build 後に `apps/web/out` を静的サーバーで開く。Lighthouse は `lighthouse.yml`（warn のみ）。

---

## カタログを追加・更新する流れ

収集元は venue で使い分ける。学会収集器（arxiv 以外）は出力先を環境変数 `PAPERPILOT_OUTPUT_ROOT` で受け取る（既定値なし）。

```bash
# 1) 収集（どれか 1 つ）
#   arXiv 自己申告（部分収録、採択の 3〜4 割。どの venue でも可）
pnpm exec tsx apps/pipeline/src/conference/arxiv/cli.ts --conference <slug> --venue <TOKEN> \
  --query 'co:"<Conf Year>"' --max 1600 --output-root data/inputs
#   全件: OpenReview = ICLR/NeurIPS/ICML（Oral/Spotlight の公式ラベル付き）
PAPERPILOT_OUTPUT_ROOT=data/inputs pnpm exec tsx apps/pipeline/src/conference/openreview/cli.ts \
  --conference iclr-2026 --venue ICLR --venueid "ICLR.cc/2026/Conference"
#   全件: CVF Open Access = CVPR/ICCV。oral 区分が無いので arXiv 申告の oral を重ねる
PAPERPILOT_OUTPUT_ROOT=data/inputs pnpm exec tsx apps/pipeline/src/conference/cvf/cli.ts \
  --conference cvpr-2025 --venue CVPR --cvf-id CVPR2025 --oral-arxiv-query 'co:"CVPR 2025"'
#   全件: ACL Anthology = ACL/EMNLP/NAACL
PAPERPILOT_OUTPUT_ROOT=data/inputs pnpm exec tsx apps/pipeline/src/conference/acl/cli.ts \
  --conference acl-2025 --venue ACL --xml-id 2025.acl --oral-arxiv-query 'co:"ACL 2025"'

# 2) summary → ページ → （新規なら）scaffold
pnpm exec tsx apps/pipeline/src/catalog/buildSummaryCli.ts --conference <slug>
pnpm exec tsx apps/pipeline/src/catalog/buildPagesCli.ts          # --conference なしで conferences.json も作り直す
DISPLAY="<Display>" LEDE="<lede>" pnpm exec tsx apps/pipeline/src/conference/scaffold/cli.ts --conference <slug>
pnpm exec tsx apps/pipeline/src/release/derived/searchIndexCli.ts  # 横断検索の索引（--check で差分検査）
```

- **`buildPagesCli --conference X` は X の `papers.json` だけを書く。** `conferences.json` と要旨シャードは作り直さないので、最後に `--conference` なしで実行する。全件ビルドは全学会の検証を先に済ませ、1 学会でも失敗すれば何も書かない。
- **縮小ゲート:** 公開済みより行数が減る、Oral 数が減る、公開済みの `paper_id` が 1 件でも消える、要旨・著者が空になる、公開済みの `papers.json` が読めない — どれかなら何も書かずに exit 1。意図した変更だけ `--allow-shrink-for <conf>`（複数可）か `--allow-shrink` で通す。workflow では dispatch 入力 `allow_shrink_for` がこれになる。
- **Oral 一覧の保持:** CVF/ACL は oral 区分を持たない。再収集で Oral 一覧が空でも既存の `oral_summaries_ja.md` を残す。消したいときだけ `--clear-oral`。overlay の取得が `--oral-max` に達したら不完全とみなして既存を残す。
- **ACL の巻チェック:** 必要な巻が欠けていれば何も書かずに exit 1。その年に本当に無い巻だけ `--allow-missing-volume <id>`。
- **新しい学会の文言:** `scaffold/cli.ts` が `data/config/conference-copy/<slug>.json` を書き、`apps/web/lib/catalog-copy.ts` が読む。共有の manifest は使わない。
- **無料の家系図:** S2 は 429 が多く、`buildLineageCli` は arxiv_id が要る。OpenReview/CVF/ACL 由来（arxiv_id なし）には `buildConferenceLineageCli`（OpenAlex で題名を解決、LLM 不要）を使う。

---

## 絶対ルール

1. **API キーは環境変数（`.env`・GitHub Secrets・Cloudflare Secrets）だけに置く。`config.yaml`・ソース・生成物・ログに書かない**
2. **`.env` は `.gitignore` で除外済み。commit 前に `git status` で確かめる**
3. **外部 API を叩くテストを書かない。`fetch` を注入してモックする**
4. **Stage の入出力の型（Stage I/O 契約）を変えない**
5. **スコアの正規化式・重みを仕様なしに変えない**
6. **Stage 1 はフィルタだけ。スコア計算を混ぜない**
7. **Signal は `enrichBatch` を優先する。1 件ずつの処理は遅い**
8. **seen_ids は `{id: timestamp}` 形式。`max_age_days` で消す**
9. **run_history には `finished_at` / `sources_status` / `errors` を入れる**
10. **Slack 通知は webhook 未設定なら何もしない（パイプラインを失敗させない）**
11. **LLM 呼び出しは `LLMProvider` インターフェース（`collect/llm/provider.ts`、実装は `lineage/llm/`）を通す。Groq・Gemini・Claude を `fetch` で直接叩く二重実装をしない**
12. **カタログ系の道具は収集器の出力（`data/inputs/<conf>/papers_YYYY-MM-DD.csv`）だけを入力にする。venue・citation・著者を再クロールしない**
    - 例外（家系図）: 引用グラフ（references / citations）の取得は許す。焦点論文の `venue` / `venue_tier` / `citation_count` / `github_stars` は `papers.json` の値を優先する
13. **`data/published/<conf>/lineage.json` の生成元は `lineage/conference/` の builder だけ。手で編集しない**
14. **`data/published/themes/<slug>/lineage.json` の生成元は `lineage/theme/cli.ts` だけ。`themes-manifest.json` の生成元は `generateThemesManifestCli.ts` だけ。手で編集しない**（詳細は下の「テーマ家系図」）
15. **論文のメタデータ（題名・著者・venue・DOI・引用数・関係）を作り話で埋めない。** 取れなかった値は空・null・失敗として記録する
16. **公開・デプロイ・dispatch・通知・merge・KV 書き込みはユーザー承認の後だけ**
17. **論文は安定した ID（DOI・arXiv・OpenAlex・S2）と明示した代替規則で重複をまとめる。題名だけで同じ論文と見なさない。** 出典（どの API のどの記録か）を保つ
18. **LLM の要約と関係ラベルは信用しない派生データとして扱う。** 根拠（引用文・API の記録）へのリンク、schema の検査、キャッシュの版、`unknown` や規則への fallback を必ず残す
19. **commit は 1 つの論理単位にし、小さく戻せる形にする。** 指定したパスだけを stage し、秘密・生成物・無関係な変更を入れない

### テーマ家系図（ルール 14 の詳細）

- **依頼の流れ:** `/themes/` のフォーム → `apps/api` の `POST /api/themes`（origin 許可リスト → 受付スイッチ → 入力検査 → manifest で重複確認 → 止める一覧 → Durable Object で枠を数える → KV `theme_route` を読んで行き先を決める）。今の値は `cloudflare`（2026-12-31 23:34 JST から）で、Workflow `paperpilot-theme-route` が Container で `lineage/theme/cli.ts` と検査を動かし、App の commit で develop に入れ、`pages.yml` が配る（#1108）。**鍵が無い・読めない・形が違う・`github` なら GitHub**: `theme-on-demand.yml` → `lineage/theme/cli.ts` → 候補 → 最新 `develop` へ CAS で promote → exact SHA を公開。`cloudflare` でも、遮断器が開いている・別の依頼が動いている・1 日 10 件か 1 か月 10 件（UTC）を超えた・Container が古い（ずれの集合 `drift-set-v1.json` のファイルを変えた merge の後、`pipeline-deploy` を流すまで）・公開の前に失敗した、のどれかなら `new_only` 付きで `theme-on-demand.yml` へ渡す。公開の後、深さ 1 で論文 30 未満か関係 5 未満なら GitHub が拡張版を作る（当たらず、arXiv の本文を上限まで読み切れていなければ `arxiv-rebuild`）。手順は runbook の「運用: 新しいテーマの依頼を自動で Cloudflare に流す経路」。完了の正本は公開済みの `themes-manifest.json`（ブラウザが polling）。`GET /api/themes/status?request_id=<id>` は稼働中（R2-47）: `request_id` が無い・形が違えば 400、正しければ先に依頼の台帳、台帳で答えられなければ（行が無い・読めない・GitHub で作る依頼）対応する run を GitHub から読んで `{ ok: true, status: "run", run }`（該当なしは `run: null`。15 秒キャッシュ）、GitHub に聞けなければ 503。この route は origin で 403 にしない。
- **止める一覧（#1108）:** `data/config/theme_suppressions.json`（slug の sha256 と日付だけ。名前と理由は書かない。書き方は `data/README.md`、取り下げは runbook の「自動 10」）に載ったテーマと、`theme_aliases.json` で同じになる別名は断る（公開済みのテーマの更新は、その slug そのものが載ったときだけ止まる）。見る場所: ① 受付 `apps/api/src/routes/themes.ts`（Worker に同梱した一覧なので次の配備まで古いことがある。`lib/theme-suppressions.ts`） ② Cloudflare の経路 `apps/api/src/publisher/prod-new-theme.ts` の `lookForTheme`（develop の一覧。事前の確かめ・引き継ぎ・見回り・公開の直前） ③ GitHub の promote の各回 `apps/pipeline/src/release/promote.ts` の `assertNotSuppressed`（先端の一覧）。②③ は読めなければ公開しない。
- **slug:** 正本は `packages/core/src/slug/theme.ts` の `themeSlug()`。`apps/web/lib/themes-slug.ts` はそれを再 export する。`apps/api/src/lib/slug.ts` はまだ 1:1 の複製（core へ移す TODO あり）。規則を変えるときは両方とテストを同時に変える。
- **出力パスは `themeSlug()` の戻り値だけで作る。** 生の `--theme` 文字列をパスに使わない（path traversal 防止）。
- **スキーマは会議版と互換**（`root` / `nodes` / `edges` / `meta`）。`meta.theme` / `meta.slug` / `meta.keywords` / `meta.seeds` / `meta.depth` / `meta.since_year` / `meta.generated_at` を持つ。
- **manifest は builder の中で作らない**（並列実行の競合を避ける）。`rel` が許可 enum 外のテーマは manifest から外す。
- **OpenAlex が主:** workflow は `--primary-source openalex` で起動する（S2 の共有 IP 制限を避ける）。`--primary-source s2` は旧経路。OpenAlex には `PAPERPILOT_OPENALEX_API_KEY` を `Authorization: Bearer` ヘッダで送る（`collect/http/openalexGate.ts`。無ければ鍵なしの共有枠）。OpenAlex は mailto の polite pool を廃止したので、メールは送らない（#558）。
- **ノイズ除け 5 層:** S2 の `fieldsOfStudy`（Computer Science / Mathematics / Linguistics）、OpenAlex の `primary_topic.field.id:fields/17`（Computer Science。canonical seed 段では keyword seed の多数派 subfield 外の survey・候補を除く）、seed の話題一致（2 語は両方、3 語以上は半分以上）、基盤論文の引用数フィルタ（seed 最大の 2 倍超で methodology でないもの）、実装系の denylist（`data/config/lineage_denylist.json`）。実装は `lineage/theme/seedFilters.ts` ほか。
- **別名:** seed が 0 件なら `data/config/theme_aliases.json` の代替語を順に試す。
- **不完全ビルドのゲート:** 公開済みより node/edge が減る、公開済みの焦点論文・node・edge が消える場合は公開しない（再実行か `--allow-incomplete`）。焦点論文が 1 本も残らなければ subject failure（exit 4、`--allow-incomplete` でも通らない）。
- **workflow は `--llm-strict ambiguous` を渡すが、既定は LLM なし（`PAPERPILOT_LINEAGE_LLM` 未設定 = `off`）なので効かない**（CLI が「ignored」と出す。効くのは `PAPERPILOT_LINEAGE_LLM=on` のときだけ。CLI 自体の `--llm-strict` の既定は `off`、`--primary-source` の既定は `s2`）。Groq の無料枠（Free Plan。2026-12-19 に `console.groq.com/docs/rate-limits` で確認）は `openai/gpt-oss-120b`・`openai/gpt-oss-20b` とも 10 RPM / 100 RPD / 8K TPM / 200K TPD で、`all` は破綻する。内蔵の RPM 制限（`openai/gpt-oss-120b` と `openai/gpt-oss-20b` の 2 つだけ 10、他のモデルは 25。`PAPERPILOT_GROQ_RPM` で上書き）は日次上限を追わない。
- **Groq の遮断器:** `lineage/llm/groq.ts` は使えない応答（200 以外・JSON でない本文・空の choices・空の content）が 3 回続くと遮断し、以後は API を呼ばずにヒューリスティックへ落ちる。成功で数え直す。
- **プロンプトの質:** `lineage/llm/base.ts` の `CLASSIFY_SYSTEM_PROMPT` はテンプレ文の翻訳を禁じる。テンプレ的な根拠は分類結果として受け取らない。テンプレを足すときは両方を同時に直す。
- **分類キャッシュ:** `data/state/lineage-cache/classifications.json` を全 builder で共有する。書く直前にディスクから読み直して合わせ、ロック（`apps/pipeline/src/shared/lock.ts`）と原子的な置き換えで書く。
- **並列依頼:** concurrency group を使うのは `queue: max` 付きだけにする（`queue` の無い group は pending を 1 件しか持たず、古い依頼を落とす）。現状は 9 本: `pages-release`・`pages-rollback-apply`・`cf-shadow-preview`（同じ group で FIFO。既定の `single` だと古い待ちがキャンセルされるため）、`collect-weekly`・`conference-on-demand`・`theme-on-demand`（`pages-release` を呼ぶジョブを `cancel-in-progress: false` + `queue: max` で直列化）、`regen-themes`・`regen-retry`（同じ group `regen-themes` を共有）、`theme-feeds`（CPU gate の再 dispatch が押し出されないようにするため #945）。例外は手動・配備の 2 本で、どちらも自分専用の group を持つ: `pipeline-deploy`（待ちは最新の 1 件だけ残り、始まった時点の develop の先端を配る #1043）と `pipeline-prune-images`（#1049。`pipeline-deploy` の group は共有しない。待っている配備を取り消すため）。生成ジョブは書き込み権限を持たず、promote が最新 `develop` に対して許可パスと base SHA を検査して CAS で入れる。
- **監査:** `auditThemeSeedsCli.ts`・`auditLineageQualityCli.ts`。`data-audit.yml` が該当パスの push/PR で走る。

---

## CI / GitHub Actions

`.github/workflows/` の Node workflow は 27 本（使い捨ての `stage0-s2-probe`・`pacer-measure` を含む）。どれも `permissions: {}` を最上位に置き、ジョブに最小権限を付ける。action は commit SHA で固定し、`./.github/actions/setup-pnpm` で Node 24 と依存を入れる。dispatch 入力は `env:` 経由でだけシェルに渡し、全体一致の正規表現と改行の拒否で検査する。

🔴 **トリガ表** — 名前から推測せず `on:` 節を確かめること。

| workflow | push | PR | schedule | dispatch | その他 |
|---|:--:|:--:|:--:|:--:|---|
| `tests` | ✅ `develop`/`main` | ✅ | | ✅ | job 名 `test`（必須チェック名を保つ） |
| `data-audit` | ✅ `develop`/`main`（paths） | ✅（paths） | | ✅ | |
| `pages` | ✅ `develop`（paths） | | | | `pages-release` を呼ぶ。先に公開したテーマの全検査の失敗を知らせ、全検査が通った公開で閉じる（`post-publish-alert`、#1148・#1166） |
| `pages-release` | | | | | `workflow_call` のみ（reusable） |
| `pages-rollback` | | | | ✅（`ROLLBACK` 確認） | `pages-rollback-apply` を呼ぶ |
| `pages-rollback-apply` | | | | | `workflow_call` のみ（`pages-rollback` が呼ぶ。`paperpilot-pages-production` group を持つ） |
| `cf-shadow-preview` | | | | ✅ のみ（`develop` から。`confirm: cf-shadow`） | `deploy`・`stop`・`cleanup`（#1025）。影の版を Pages の preview `cf-shadow`（`https://cf-shadow.paperpilot.pages.dev`）で見る。`pages-release` と同じ group `paperpilot-pages-production`（`queue: max`）で本番の配備と同じ列。本番の設定と応答が前後で同じことを確認して終わる。終わりは `cleanup` |
| `e2e` | ✅ `develop`（paths） | ✅ `develop`（paths） | | ✅ | Playwright 3 エンジン |
| `lighthouse` | ✅ `develop`（paths） | ✅（paths） | ✅ `0 2 * * 1` | ✅ | |
| `container-image` | | ✅（paths） | | ✅ | design 56 段階 2。`docker/pipeline/Dockerfile` を build し、秘密が入っていないこと・非 root で動くこと・ネットワークなしで CLI と埋め込みモデルが読めることを確かめる（image は push しない） |
| `prod-e2e` | | | ✅ `40 3 * * 1` | ✅ | `workflow_run`: 公開し得る 8 本（pages など）が `develop` で完了したあと本番に `@prod` を流す。GITHUB_TOKEN で起動された run（拡張版・regen-retry 経由の regen-themes）は `workflow_run` を起こさないので、`theme-on-demand`・`regen-themes` の `prod-e2e` ジョブが release の後に dispatch する（#508） |
| `regen-retry` | | | | ✅ のみ | 毎日 Worker の Cron Trigger（`30 0 * * *`）が dispatch（#711。GitHub の schedule は 6〜17 時間遅れ・欠落があったため）。`regen-pending.json` のテーマを `regen-themes` で作り直す（空なら何もしない） |
| `conference-watch` / `theme-feeds` | | | | ✅ のみ | 月曜（UTC）に Worker の Cron Trigger（`apps/api/wrangler.jsonc` の `30 0 * * *`、`watchdog/scheduled.ts`）が dispatch（`theme-feeds` は `days=45`） |
| `alert` | | | | ✅ のみ | Worker の cron が問題の集合が変わったとき（解消時は resolved）と、同じ問題が続く間は 7 日ごとに dispatch。`prod-e2e` も失敗・回復時に dispatch（channel `prod-e2e`）。新しいテーマの経路（#1108）も遮断器などを知らせる（`status=note` は開いている Issue に書くだけで、開きも閉じもしない） |
| `collect-weekly` / `collect-daily-watch` / `regen-themes` / `theme-on-demand` / `conference-on-demand` / `conference-lineage-regen` | | | | ✅ のみ | |
| `pipeline-deploy` | （✅）`develop`（paths）。変数 `PAPERPILOT_PIPELINE_AUTO_DEPLOY` が `on` のときだけ配る | | | ✅（`develop` だけ） | design 56 段階 2・design 57 §19.6（#1043）。GitHub の runner で pipeline Worker（`paperpilot-pipeline`、Container つき）を deploy する。GitHub の secret から Worker の secret を写すのは手動のときだけ。何も有効にしない |
| `pipeline-prune-images` | | | | ✅ のみ（`develop` だけ） | #1049。pipeline の古い Container image を消す。既定は一覧だけで、`delete` を入れたときだけ消す |
| `pacer-measure` | | | | ✅ のみ | design 56 段階 1 の使い捨ての測定。公開済みの 1 テーマを全体 Pacer の on/off で作り直し、S2・arXiv の送信間隔と出力を比べる（公開はしない） |
| `snapshot-capture` | | | | ✅ のみ | design 56 段階 2 の受け入れ (1)（#849）。監査済みテーマを offline snapshot に固め、runner でネットワークなしに再生してバイト一致を確かめる。`upload=true` で pipeline Worker 経由で非公開の R2 に置く（公開はしない） |
| `legacy-redirects` | | | | ✅（`REDIRECT` 確認） | 旧 GitHub Pages に転送サイトを出す |

- **GitHub の `schedule` を持つのは `lighthouse`・`prod-e2e` の 2 本。** 見張りの通知・新しい回の検知・テーマの新着フィード・作り直しの再試行（`regen-retry`、毎日）は Worker の cron が dispatch する（GitHub の schedule は遅れ、60 日使わないと止まるため）。カタログは自動では更新されない。更新は dispatch で明示的に回す。
- `tests.yml`: tracked な `*.py` が 0 件か → Biome → typecheck → 本番 Worker の `wrangler deploy --dry-run`（#1025。`PublisherPointer` の entrypoint が束にあり、Pages の Function のコード（`ThemeDataServer`・`PP_THEME_FUNCTION`・`x-pp-manifest-key`）が無いこと）→ web build → test（skip は warning）→ `validate bundle`。
- `data-audit.yml`: `data/published/themes/*/lineage.json`・`themes-manifest.json`・`data/published/*/lineage.json`・関連 builder/auditor の変更で 2 つの監査を走らせる。
- `pages.yml`: `data/published/**`・`data/config/conference-copy/**`・`data/config/theme_adjacent_nodes.json`・`apps/web/**`・`packages/core/**`・`schemas/**`・lockfile・`apps/pipeline/src/release/**` などの push で、`source_sha: github.sha` を `pages-release.yml` に渡す。
- 収集の 2 本は collector を `--fail-on-errors` で起動する（取得元・出力・状態ファイルの失敗、不完全なキーワード、有効な取得元なしで exit 1）。シグナルの劣化は失敗にせず run_history の `degraded_signals` に残す。daily-watch は失敗時もコミット step を走らせ、`data/inputs/daily`・`data/state/seen_ids.daily.json`・`data/state/run_history.daily.jsonl` を `release/cli.ts commit-push` で入れる（入れないと同じヒットを再通知する）。weekly は失敗時に `data/state/run_history.jsonl` を artifact に残す。
- 生成系（weekly・regen-themes・theme-on-demand・conference-on-demand）の形は共通: 書き込み権限なしで候補を作る → `release/cli.ts package` → artifact → 別ジョブの `release/cli.ts promote <kind>` が最新 `develop` に CAS で入れる（promote 先ツリー自身のコードで共有出力を作り直して検査する）→ promote した exact SHA を `pages-release.yml` に渡す。
- **CPU gate（#905 / #945）:** テーマを作る job（`theme-on-demand`・`regen-themes` の `generate`、`theme-feeds` の `feeds`）は checkout 直後に `.github/actions/cpu-gate` を走らせる。drift 側の CPU（int8 カーネルが `x64-maddubs`）なら生成の前に止まり、`cpu-retry` job が同じ入力と `cpu_attempt + 1` で最大 4 回まで dispatch し直す。`CPU_GATE_MODE=off` は止めず報告だけにする。**drift で止まった run は「失敗したジョブを再実行」しない**（二重に dispatch される。dispatch し直す）。
- `.github/workflows/*.yml` を push するには PAT に `workflow` scope が要る。

### GitHub Secrets と environments

「登録」は `gh secret list`・`gh api repos/<repo>/environments/<env>/secrets` で確かめる（下は 2026-12-27 時点）。未登録のものは workflow が参照するだけの任意の secret（空なら使わない）。

| 名前 | 使う workflow | 用途 | 登録 |
|---|---|---|:--:|
| `PAPERPILOT_GROQ_API_KEY` | regen-themes、theme-on-demand、collect-weekly、pacer-measure、snapshot-capture | Groq（家系図分類。テーマは `PAPERPILOT_LINEAGE_LLM=on` のときだけ読む） | ✅ |
| `PAPERPILOT_S2_API_KEY` | regen-themes、theme-on-demand、collect-weekly、conference-lineage-regen、stage0-s2-probe、pacer-measure、snapshot-capture、pipeline-deploy | Semantic Scholar | ✅ |
| `PAPERPILOT_OPENALEX_API_KEY` | regen-themes、theme-on-demand、theme-feeds、collect-weekly、collect-daily-watch、pacer-measure、snapshot-capture、pipeline-deploy | OpenAlex の API キー（無ければ鍵なしの共有枠） | ✅ |
| `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` | pages-release、pages-rollback-apply、cf-shadow-preview | environment `cloudflare-pages-deploy`（develop のみ）の secret | ✅ |
| `PAPERPILOT_PACER_TOKEN` | theme-on-demand、regen-themes、collect-weekly、conference-lineage-regen、pacer-measure、snapshot-capture、pipeline-deploy | 全体 Pacer（design 56 段階 1）の認証トークン。変数 `PAPERPILOT_PACER_URL` と両方あるときだけ、Semantic Scholar・arXiv に送る前に本番の Worker で予約を取る（無ければ run の中の pacer だけで動く）。`pipeline-deploy` は pipeline Worker の `PACER_TOKEN` に写す | ✅ |
| `PAPERPILOT_PIPELINE_TOKEN` | pipeline-deploy、snapshot-capture | pipeline Worker（`paperpilot-pipeline`）の `/api/pipeline/*` の bearer。`pipeline-deploy` が Worker の secret `PIPELINE_TOKEN` に写す（値は stdin だけ）。`snapshot-capture` は snapshot を置くときに読む | ✅ |
| `CLOUDFLARE_PIPELINE_DEPLOY_TOKEN` | pipeline-deploy、pipeline-prune-images | `paperpilot-pipeline` の deploy（environment `cloudflare-pipeline-deploy` に置く。無ければ deploy の前に止まる） | ✅ |
| `PAPERPILOT_INGEST_TOKEN` | regen-themes、theme-feeds、collect-weekly | 段階 3 の取り込みの影（#964）の bearer。Worker `paperpilot-themes` の secret `PUBLISHER_INGEST_TOKEN` と同じ値で、`ingest-shadow` の job の投稿の step の env にだけ渡す。job は変数 `PAPERPILOT_INGEST_SHADOW` がちょうど `on` のときだけ動く（2026-12-26 に `on` を設定済み。job は動いている） | ✅ |
| `PAPERPILOT_GEMINI_API_KEY` | regen-themes、theme-on-demand、pacer-measure | 予備の分類器（任意） | 未登録 |
| `S2_API_KEY` | collect-weekly、conference-lineage-regen | 旧名の予備（`PAPERPILOT_S2_API_KEY` が空のとき。任意） | 未登録 |
| `GROQ_API_KEY` | collect-weekly | 旧名の予備（`PAPERPILOT_GROQ_API_KEY` が空のとき。任意） | 未登録 |
| `GEMINI_API_KEY` / `CLAUDE_API_KEY` | collect-weekly | 収集の Stage 4（任意） | 未登録 |
| `OPENALEX_EMAIL` | collect-weekly、collect-daily-watch、conference-lineage-regen、regen-themes、theme-on-demand、pacer-measure、snapshot-capture | `PAPERPILOT_OPENALEX_EMAIL`（連絡先。OpenAlex には送らない。任意） | 未登録 |
| `GH_PAT` | collect-daily-watch | push 用 PAT（無ければ `github.token`。任意） | 未登録 |
| `SLACK_WEBHOOK_URL` | collect-daily-watch | 通知と失敗通知（任意） | 未登録 |
| `LHCI_GITHUB_APP_TOKEN` | lighthouse | 任意 | 未登録 |

- `cloudflare-pages-deploy`: deploy と rollback（と `cf-shadow-preview` の `preview`）のジョブだけが使う。develop のみ許可。
- `cloudflare-pages-production`: secret なし。どのジョブも `environment:` に書かない。`record` ジョブが REST API で書く「正常に出た SHA の台帳」。ジョブに `environment:` を書くと smoke の前に成功扱いの Deployment ができてしまうので、名前を分けている。
- `cloudflare-pipeline-deploy`: `pipeline-deploy` の deploy のジョブと `pipeline-prune-images` だけが使う（`develop` だけ）。secret `CLOUDFLARE_PIPELINE_DEPLOY_TOKEN`（2026-12-23 登録。Containers Edit・Workers Scripts Edit、90 日。無ければ deploy の前に止まる）。
- `github-pages`: `legacy-redirects.yml` だけが使う。
- リポジトリの変数（secret ではない。`gh variable list` で名前一覧を見る）: `PAPERPILOT_PACER_URL`（全体 Pacer の Worker の origin。`https`。`PAPERPILOT_PACER_TOKEN` と両方あるときだけ全体 Pacer が有効）・`PAPERPILOT_ARXIV_HTML`・`PAPERPILOT_CROSSREF_REFERENCES`・`PAPERPILOT_DBLP_VENUES`（登録済み）。`PAPERPILOT_INGEST_SHADOW` は段階 3 の取り込みの影のスイッチ（ちょうど `on` のときだけ `regen-themes`・`theme-feeds`・`collect-weekly` の `ingest-shadow` job が動く）。**`on` を設定済み**（2026-12-26 10:43:57Z。`gh variable list` で `on` を確認。消せば job は skip）。`PAPERPILOT_PIPELINE_AUTO_DEPLOY`（#1043。`on` のときだけ develop への push で pipeline を配る）は未登録。未登録の `PAPERPILOT_ARXIV_HTML_MAX_FETCHES`・`PAPERPILOT_GROQ_RPM`・`PAPERPILOT_LINEAGE_LLM`・`PAPERPILOT_S2_DESCENDANT_SEARCH` は workflow が参照するだけの任意の変数（空なら CLI の既定値。`PAPERPILOT_LINEAGE_LLM` は既定で `off`）。
- `PAPERPILOT_REPLAY_SHADOW` は段階 3 の P の再生（GitHub の promote commit P を Container のゲートの再生の形 `gate.mode: "replay"` で掛け直して比べ、受け入れ A1 を数える。#992・#994、design 57 D-57-24 ★a）のスイッチで、取り込みの影の `PAPERPILOT_INGEST_SHADOW` とは別。ちょうど `on` のときだけ、`theme-on-demand`・`conference-on-demand`・`conference-lineage-regen` の promote の後に、見るだけの job `ingest-shadow`（`continue-on-error`。promote・release・公開は待たない）が P を Publisher に知らせる。テーマの P は `GET /api/publisher/state` の `replay.pending` に出て、再生の run と運用者の `replay-verdict`（下の API の節）で比べる（会議の P は再生しない。取り込みの影の行として数える）。**`on` を設定済み**（2026-12-26 15:23:39Z。`gh variable list` で `on` を確認。消せば job は skip）。
- Worker `paperpilot-themes` の secret（Cloudflare 側。`wrangler secret list --name paperpilot-themes` で名前だけ確かめる。2026-12-27 時点）:

| 名前 | 用途 | 登録 |
|---|---|:--:|
| `GH_DISPATCH_PAT` | テーマ依頼の dispatch（Cloudflare の経路では、引き継ぎ・拡張版・`tests.yml` などの起動と run の確認）（fine-grained、このリポジトリのみ、Actions: Read & write） | ✅ |
| `PACER_TOKEN` / `PACER_ENABLED` | 全体 Pacer の認証とスイッチ（`PAPERPILOT_PACER_TOKEN` と同じ値） | ✅ |
| `GITHUB_APP_PRIVATE_KEY` | 段階 3 の Publisher の GitHub App `paperpilot-publisher-taichiiiiiiii` の秘密鍵（PKCS#8 に変換して入れる）。App ID・installation ID は `wrangler.jsonc` の `vars`（`GITHUB_APP_ID`・`GITHUB_APP_INSTALLATION_ID`、秘密ではない） | ✅ |
| `PUBLISHER_TOKEN` | `/api/publisher/*`・`/api/publisher-jobs/*`・`/api/theme-route/*` のオペレーターの bearer | ✅ |
| `PUBLISHER_INGEST_TOKEN` | 取り込みの影の端点の bearer（GitHub の `PAPERPILOT_INGEST_TOKEN` と同じ値。`PUBLISHER_TOKEN` と同じ値にしない）。入れ替えの間だけ旧い値を `PUBLISHER_INGEST_TOKEN_PREVIOUS` に置く | ✅（`_PREVIOUS` は入れ替えの間だけ） |
| `PUBLISHER_ENABLED` | Publisher のスイッチ（ちょうど `1` のときだけ有効。無ければ Publisher の route は 404） | 有効 `1`（2026-12-26 から。2026-12-31 からは訪問者の依頼の公開にも要る。消すと、新しい依頼は GitHub へ渡る） |

  2026-12-26 に `paperpilot-themes` から `EGRESS_S2_API_KEY`・`EGRESS_OPENALEX_API_KEY` を外した（Container の鍵は `paperpilot-pipeline` にだけ置く）。手順・期限は `docs/migration/p5-runbook.md` の「運用: 秘密と期限」。

---

## 公開（Cloudflare Pages）とロールバック

`pages-release.yml`（group `paperpilot-pages-production`、`cancel-in-progress: false`）は 3 段 + 記録（#602 で 6 段から）。

1. **validate** — SHA・`release_kind`（`normal` のみ）・request_id を検査 → exact SHA を checkout → Biome・typecheck・web build・全テスト → `release/cli.ts no-skip-gate`（skip が 1 件でもあれば失敗）→ `auditThemeSeedsCli`・`auditLineageQualityCli`・`searchIndexCli --check`。
   - **attested（#570）**: theme-on-demand が promote の `validated_tree`（promote が検証した commit の木の ID）を `attested_tree` で渡し、呼び出し元が theme-on-demand で、かつ exact SHA の checkout の木と一致するときだけ、Biome・typecheck・web build・全テスト・no-skip を飛ばす（監査 3 つは流す）。飛ばした 5 つは `full-validation` ジョブが同じコマンドで deploy と並列に流す（deploy は待たない）。木が違う・呼び出し元が違うときは全部 validate で流す。
2. **build** — `pnpm --filter @paperpilot/web build` → `release/cli.ts marker apps/web/out` → `validate local $SHA apps/web/out` → artifact `cf-pages-$SHA`
   - **web build の使い回し（#601）**: attested のときは build せず、promote が検証した木で作った `apps/web/out`（artifact `promote-web-<run>-<attempt>`、`attested_web_artifact`）を取り込み、`release/cli.ts verify-web-artifact` で stamp の commit・木と、配信するデータのバイトが exact SHA の checkout と同じことを確かめる。artifact を取れなければ（upload は `continue-on-error`、保持 3 日）git から build する。`full-validation` は独立に作り直したビルドと配備した `cf-pages-<sha>` を `compare-rebuild` で比べる（一覧とデータのバイトだけ、HTML/JS は promote を信頼）。
3. **publish**（#602 で admit・deploy・smoke を 1 ジョブに）— environment `cloudflare-pages-deploy`、develop のみ（develop 以外の ref は build の最初の step で失敗させる）。
   - 鮮度確認（旧 admit）: SHA が `origin/develop` の祖先で、公開対象のパスが tip と同じときだけ `deployable=true`（古いリリースを出さない）。このパス集合は `pages.yml` の paths に含まれていること（契約テスト）。以降の step はすべて `deployable` のときだけ。
   - deploy: marker を確かめ、`wrangler pages deploy … --commit-hash=$SHA` → `release/cli.ts cf-deployment-id`（commit_hash で絞る。wrangler の出力を読まない）。Cloudflare の秘密はこの 2 step の env だけ。
   - smoke: `release/cli.ts validate smoke` をデプロイ固有 URL、続けて `"$PUBLIC_ORIGIN"`（`--wait-marker … --expect-bytes …`）。最後に `deployed=true` を出す。
   - **data-only 高速公開（#603、PUB-70〜72）**: theme-on-demand の promote が最後の known-good からの差分をテーマのデータだけと判定したら、promote は data-only 表で検証し、release は `fast-publish` 1 ジョブ（木と known-good の再確認 → data-only 検査・監査 3 つ → web build の照合 → marker・`validate local` → 鮮度確認 → deploy → smoke）で公開する。validate/build/publish は飛ばし、`full-validation`（全検査）は公開後に並列。落ちたら自動ロールバックせず、`post-publish-alert` が annotation と issue（`alert.yml` channel `post-publish`）で知らせる。木や基点が合わない・web build を取れないときは通常の attested でない release に戻る（validate は `data_only_base` があれば attested を認めず全部流し、build は git から）。data-only の判定はパスに加え mode 100644・20 MiB 以下、known-good は Actions bot の `gh-record` 形の記録だけ。build 出力を読むテストは `out/`・`public/` の指定か `// @reads-built-site` で data-only 表に選ばれる。
   - **Publisher の App の push の高速公開（#1148、PUB-73）**: App の push で起きた `pages.yml` は、最後に記録された通常の公開から後の develop の本線のどの段も「GitHub が App の commit と認める（作者の login と id・committer は `web-flow`・署名は有効・親は 1 つ）テーマのデータだけの変更」か「`docs/`・一番上の `*.md`・`apps/api/test/`・`apps/pipeline/test/` の普通のファイルだけの commit か merge」（#1166）と `release/appRelease.ts prove` が証明できたときだけ、`fast-publish` で先に公開する。公開前に `appRelease.ts check`（web build・data-only の検査・監査・索引・build 出力を読むテスト・no-skip）を流す。違う・読めない・赤は同じ run で全経路。公開後は `full-validation` → `record`、赤か、配備した後に全経路も終わらなければ `pages.yml` の `post-publish-alert`（直した版が公開されれば閉じる）。**最後の公開の後にそれ以外の merge が 1 つでもあると全経路**なので、`pages.yml` を起こさないコードの merge の後に `pages.yml` を 1 回流しておくと次の依頼が速い。設計 54 §4.4。
4. **record** — publish が `deployed=true`（deploy と smoke まで通った）で、（attested のとき）`full-validation` が成功したときだけ。`release/cli.ts gh-record` が `cloudflare-pages-production` に GitHub Deployment と success status を書く（payload に `source_sha`・`cf_deployment_id` など）

smoke が失敗すると、壊れたデプロイが記録なしで残る。attested の `full-validation` が deploy のあとに赤になったときも同じで、サイトは出たまま run が赤になり、`upgrade`・`prod-e2e` は走らない（運用者は原因を見て、直すか、失敗した job の再実行か `pages-rollback.yml`）。運用者はすぐ `pages-rollback.yml` で最後に記録された SHA に戻す（自動ロールバックはしない）。

**`pages-rollback.yml`**（dispatch、`confirm=ROLLBACK`）: 対象 SHA が develop の祖先で `cloudflare-pages-production` に成功記録があるか確かめる（#1078。`inactive` を読み飛ばし、残った最新が `success` の配備だけを受ける。`[failure, success]`・`[inactive]` だけ・空は断る） → 待ちの公開を取り消し、`pages-rollback-apply.yml` を呼ぶ → `cf-verify-deployment` → `cf-rollback`（environment `cloudflare-pages-deploy`）→ smoke（marker・404・転送・ヘッダ。バイト比較はしない）→ `release_kind: rollback` で記録。作り直し（rebuild）はしない。データとブランチは戻さない。P5 以後に Cloudflare に出した SHA だけが対象。**本番では未実行。練習 B は行わないと決定（D-57-46）。戻し方は git の revert → いつもの公開。**

---

## API（`apps/api`）

Hono on Cloudflare Workers。本番設定は `apps/api/wrangler.jsonc`（Worker 名 `paperpilot-themes`、`DISPATCH_MODE=live`、KV binding `CONFIG_KV` = 本番 namespace `3e11d3e73dae42a8b94f06a9fa9de19f`、Durable Object `QUOTA` = `QuotaCounter`）。プレビューは `wrangler.preview.jsonc`（`paperpilot-api-preview`、`DISPATCH_MODE=dry-run`、プレビュー用 KV）。

| endpoint | 中身 |
|---|---|
| `POST /api/themes` | origin が KV `origin_allowlist` に無ければ 403 → `accepting` が `"true"` でなければ 503 `paused`（枠も dispatch も使わない）→ `content-type` が JSON でなければ 415、1KB 超は 413 → 入力検査 → manifest で既存なら `exists`（manifest が読めなければ 503）→ 止める一覧にあれば 400 → 枠（IP ごと 5/時、全体 10/時・40/日、Durable Object で正確に数える）→ KV `theme_route` で行き先を決め、Workflow を起こすか `theme-on-demand.yml` を dispatch（#1108）。新規は `{ ok: true, status: "queued", slug, request_id }` |
| `GET /api/health` | 読むだけ。`{ accepting, dispatch_mode, pat_configured, kv_namespace_tag, theme_route, theme_route_key, theme_fresh, theme_fresh_key }`。`theme_route`・`theme_route_key` は新しいテーマの依頼の行き先（`github`・`canary`・`cloudflare`。鍵が無い・読めない・形が違うときは `github`）と鍵の読め方（`valid`・`missing`・`invalid`・`unreadable`）（#1108）。遮断器はここに出ない。`theme_fresh`・`theme_fresh_key` は先出しの鍵の値（`off`・`record`・`on`）と読め方（#1158） |
| `/api/theme-route/:op` | 運用者だけ（Bearer = `PUBLISHER_TOKEN`。無ければ 404。`PUBLISHER_ENABLED` が無くても動く）。`GET state`（台帳・遮断器・件数）、`POST breaker_open`・`breaker_close`・`mark_stuck`・`close_row`・`release`（待っている `canary` を、全部のテストの run を付けて放す）・`pat_check`（`GH_DISPATCH_PAT` で読めるか。`{"start_tests":true}` のときだけ develop の `tests.yml` を 1 本起こす）。`/api/theme-route/rehearsal/` の `start`・`status`・`stop`・`mark_stuck`・`close_row` は公開しない練習（#1108）。`GET fresh?slug=` は先出しの記録を見せ、`fresh_drop`（`{"slug"}`）はそのテーマの先出しをすぐ恒久的に止める（#1158）。`GET cost` は費用の許しのスイッチ（pipeline の Worker の secret `COST_PERMIT`。無ければ切。2027-01-02 の値は `record`＝数えるだけ）と今月・先月の数（#1194。名前は出ない） |
| `GET /api/themes/status` | 稼働中（R2-47）。`request_id` が無い・形が違えば 400 `invalid`。正しい形（`theme-<uuidv4>`）なら、先に依頼の台帳を読み（#1108）、台帳で答えられなければ（行が無い・読めない・GitHub で作る依頼）対応する `theme-on-demand` の run を GitHub から読む。どちらも `{ ok: true, status: "run", run }`（該当なしは `run: null`、実行中は `stage` 付き。GitHub の側は 15 秒キャッシュ）。台帳から答えた `run` には `notice`（`rebuilding`・`publish_stopped`・`stopped`・`same_theme`・`not_public` か `null`）が付く。経路の名前と理由は出さない。GitHub に聞けなければ 503。origin では止めない |
| `GET /api/themes/fresh?slug=` | 先出し（#1158、設計 57 §19.10）。develop に commit 済みでサイトにまだ無いテーマの 4 ファイルの記録を `{ ok: true, fresh: { slug, commit, expires_at, files } }`（`files` は `sha256`・`size`）で返す。読むのは KV と非公開の R2（prod）だけで、台帳と GitHub は読まない。鍵が `on` でない・記録が無い・期限切れ・止める一覧・slug が不正・読めない・読み過ぎ（isolate ごとに 10 秒 300 回）は、どれも同じ `200` の `{ ok: true, fresh: null }`。origin では止めない（ACAO は許可した origin だけ）。`no-store`・`noindex`。HEAD は 404 |
| `GET /api/themes/fresh/file?slug=&name=` | 上の記録の 1 ファイル（`name` は `manifest`・`rollup`・`quality`・`lineage`）。大きさと sha256 を確かめて返す。返せないときは同じ `200` の `{ ok: true, fresh: null }`（isolate で同時に 16 MiB まで） |
| `OPTIONS /api/*` | CORS preflight。許可リストの origin だけ ACAO を返し、`Vary: Origin` |

- **受付スイッチ:** KV `accepting` が文字列 `"true"` のときだけ受け付ける。値が無い・違う・読めないときは止まる（fail closed）。
- **わざと止めた印（#1204）:** KV `planned_pause` = `{"v":1,"reason":"…","since":"2027-01-02T08:16:00Z"}`（UTC、欄の増減は不可）。受付が止まっていてこの印が正しいときだけ、毎日の見張りは異常ではなく状態として扱い、Issue を開かない。無い・読めない・形が違う・先の日時なら今までどおり知らせる。受付の開け閉めはしない。`/api/health` には出ない。手順は runbook の「運用: 新しいテーマの受付をわざと止める・再開する」。**2027-01-02 17:16 JST から受付は停止中（オーナーの決定）。`accepting` を `true` に戻すと依頼がまた全員に公開されるので、オーナーの指示なしに戻さない。**
- **先出しのスイッチ:** KV `theme_fresh` = `{"v":1,"mode":"off"|"record"|"on"}`。無い・読めない・形が違うときは `off`。`off` は書かない・見せない、`record` は記録を書くだけで読者には見えない、`on` は読者に見せる（オーナーの承認が要る、D-57-72）。2027-01-02 の値は `record`（`/api/health` で確認）。手順は runbook の「自動 11」
- **origin 許可リスト:** KV `origin_allowlist`（JSON 配列）。プレビューや `<hash>.<project>.pages.dev` を入れない。
- **空打ちモード:** `DISPATCH_MODE=dry-run` は本番の ref・origin を指していれば拒否する。本番は常に `live`。
- **KV の操作（承認が要る）:** `wrangler kv key put --namespace-id=3e11d3e73dae42a8b94f06a9fa9de19f <key> <value> --remote`。wrangler 4 は既定でローカルに書く場合があるので `--remote` を付け、`wrangler kv key get --remote` で読み戻し、`/api/health` で確かめる。各段の値と記録は `docs/migration/p5-runbook.md`。
- **Worker の Cron は 2 本**（`30 0 * * *` = 毎日の見張りと dispatch、`*/5 * * * *` = 依頼の見回り。#1108）。振り分けは `src/index.ts` の `scheduled`。どちらでもない予定は何もしない（`src/watchdog/cron.ts`）。**これより前の版へ `wrangler rollback` しない**（5 分ごとに毎日の仕事が動く）。訪問者の開いた行がある間も戻さない。
- **見張り（Worker の cron、1 日 1 回 09:30 JST）は枠の Durable Object にも届くか確かめる**（#546、`watchdog/checks.ts` の `checkQuotaDurableObject`）。送るのは読むだけの `/inflight/peek` だけ。`/consume`（書き込み）だけの障害は見逃し得る。
- D1 はまだ使っていない（P6 の項目）。
- **`PublisherPointer`（#1012・#1017、D-57-30）:** 本番 Worker `paperpilot-themes` の名前つき entrypoint（`src/pointer-entrypoint.ts`。`src/index.ts` が export）。Pages Function の service binding `PUBLISHER_POINTER`（`{service: "paperpilot-themes", entrypoint: "PublisherPointer"}`）からだけ呼べる読み口で、インターネットの URL は無い（`app.ts` の表に足さない。`apps/api/wrangler.jsonc` にも書かない）。`GET /pointer?channel=shadow` に `{version_id, manifest_key}` だけを `no-store` で答える（指し先が無ければ 404、DO が読めなければ 503）。段階 3 では `cf-shadow` の preview にだけ binding を付ける（`pages-function/preview.ts`）。`tests.yml` の dry-run はこの entrypoint が束にあることを確かめる
- **段階 3 の Publisher の運用者の仕事**（`PUBLISHER_ENABLED` がちょうど `1` の間だけ。Bearer = `PUBLISHER_TOKEN`。それ以外は 404。鍵が未設定なら 503、Bearer が違えば 401）: `POST /api/publisher-jobs/shadow-build`（theme build の影の run の版を DO に渡して `cf/shadow` に commit し、影の channel を切り替える）・`ingest-verdict`（取り込みの形の run を DO に渡して `cf/shadow` に commit し、cursor を T に進める。変わらなければ commit しない）・`replay-verdict`（P の再生の run の判定と版を GitHub の P と比べて、P ごとに 1 行を DO に記録する。何も commit しない）・`rollback-run`（影のロールバックの項目を最後まで実行する）・`prod-publish`（#1075・#1082。2026-12-29 01:19 に #1084 で運用者の公開の仕事にだけ開いた。既定は確かめだけ、`apply: true` で仕事を 1 回起こし、develop に App の commit を足して `pages.yml` が配る。最初の公開は Federated Learning（2026-12-29 02:12）。ロールバック・取り込み・rebuild の prod の仕事は閉じたまま）。影の 4 つは develop には書かない（commit は `cf/shadow` だけ。develop に App の commit を足すのは `prod-publish` の `apply` と、同じ公開の仕事を呼ぶ Workflow `paperpilot-theme-route`（#1108）だけ）。同じ route の `ingest` は Workflow 側の取り込みの影（Bearer = `PAPERPILOT_INGEST_TOKEN`）で、運用者の仕事ではない。`GET /api/publisher/state` は同じ Bearer で保護される（読むだけ）。
  手順は `docs/migration/p5-runbook.md` の「運用: 段階 3 の theme-build の影」「運用: 段階 3 の取り込みの仕事を Container のゲートで確かめる」「運用: 段階 3 の A1 を数える」「運用: 段階 3 の A3・A4・A5 の練習」。

---

## Issue 作成ワークフロー

レビューで見つかった「止めるほどではないが直したい」項目を、ユーザーが issue 作成を明示承認したときに使う。承認前は候補を報告するだけ。

1. **1 issue = 1 問題に分ける。** 関係が強くても別 issue にし、本文で相互にリンクする（`#21 の続き`）。
2. **タイトル:** `[<カテゴリ>] <日本語の要約>`。

| 接頭辞 | GitHub ラベル |
|---|---|
| `[bug]` | `bug` |
| `[docs]` | `documentation` |
| `[refactor]` / `[consistency]` / `[lint]` | `refactor` |
| `[tests]` / `[test-quality]` | `test` |
| `[typing]` | `typing` |
| `[scripts]` / `[spec-gap]` | `enhancement` |
| `[infrastructure]` | `infrastructure`（止まっていれば `help wanted` も） |

3. **本文（5 節、この順）:**

```markdown
## 概要
（1-2 段落。何が起きていて、なぜ問題か）

## 背景
（CLAUDE.md §N / 設計書 §N / 過去の事例）

## 該当
（file:line とコード片）

## 提案 / あるべき記述
（直し方、before/after）

## タスク
- [ ] 具体的な作業
- [ ] 必要ならテスト追加
- [ ] 必要ならドキュメント更新
```

4. **投入:** `gh issue create --title "…" --label "…" --body "$(cat <<'EOF' … EOF)"`。関連 issue はまとめて続けて入れる。
5. **解決時の commit:** `closes #N` を入れる（例: `fix(pipeline): … (closes #32)`）。

---

## よくある実装ミスと対策

| ミス | 対策 |
|---|---|
| API キーを `config.yaml` やソースに書く | 環境変数から読む |
| 外部 API を叩くテストを書く | `fetch` を注入してモックする |
| データのパスを直書きする | `layoutFor()` / `relLayout()` を使う |
| CLI を import しただけで通信が走る | `isMain()` で守る |
| Stage 1 にスコア計算を混ぜる | Stage 2 の keyword シグナルに移す |
| Signal で 1 件ずつ loop を書く | `enrichBatch` でバッチ API を使う |
| JS の `Math.round` / `toFixed` / `split(/\s+/)` で Python 版と結果がずれる | `packages/core/src/pycompat/` の関数を使う |
| テスト失敗のまま commit | `pnpm -r test` を通してから |
| web build をせずにテストして skip を見落とす | build → test の順に回す |
| 新しい Source/Signal/Exporter を runner に登録し忘れる | `runner.ts` の `build*()` に足す |
| collector を `--config` なしで起動する | 既定の設定パスはまだ古い値（`paperpilot/config.yaml`）なので、`--config data/config/config.yaml` を必ず渡す |

---

## 仕様変更時のルール

**仕様・設計を変えたら、このファイルと設計書（[`docs/design/`](docs/design/)）を同時に直す。**

| 変更の種類 | 直す場所 |
|---|---|
| スコアの重み・正規化式 | CLAUDE.md「スコアリング」、`data/config/config.yaml` の `weights`、`collect/stages/metricScore.ts`、設計書 |
| Stage の入出力の型 | `collect/stages/*.ts`、`apps/pipeline/test/collect/stages/`、CLAUDE.md「Stage フロー」 |
| Source / Signal / Exporter の追加 | `collect/<kind>/`、テスト、`runner.ts`、`config.yaml`、CLAUDE.md |
| LLM provider の追加 | `lineage/llm/<name>.ts`、テスト、`collect/runtime/llmProvider.ts`、`config.yaml`、`.env.example`、CLAUDE.md |
| 環境変数の追加 | `data/config/.env.example`、`collect/config/env.ts`、CLAUDE.md「環境変数」 |
| 公開 JSON の形 | `schemas/`、`packages/core` の zod、生成元と読み手のテスト |
| GitHub Actions | `.github/workflows/*.yml`、README「GitHub Actions」、CLAUDE.md「CI / GitHub Actions」、workflow の契約テスト |
| venue の tier・パターン | `collect/signals/venue.ts`、`venue.test.ts`、設計書 |

---

## Claude Code 運用ノート

- 製品の LLM provider 設定（Ollama / Gemini / Groq / Claude）は、作業エージェントの routing とは別物。混同しない。
- サブエージェントは `.claude/agents/`、手順は `.claude/skills/`（`run-verification`・`add-plugin`）。
- 変更後は差分と gate（lint・typecheck・テスト）を確かめ、結果・skip・残リスクを報告する。workflow の dispatch、issue/PR 作成、commit/push/merge、公開、通知、secret・設定の変更はユーザーの明示承認を取る。

---

## 実装ステータス

現在の状況は設計書 [`40-post-cutover-roadmap.md`](docs/design/40-post-cutover-roadmap.md)（計画）と [`41-lineage-publication-and-reliability.md`](docs/design/41-lineage-publication-and-reliability.md)（系譜の公開方針と実装メモ）、運用は [`docs/migration/p5-runbook.md`](docs/migration/p5-runbook.md) を正とする。移行の設計（39）・計画（p5-plan）・残作業表（p4-followups）などは 2026-10-10 に削除した（git の履歴に残っている）。

- カタログは 14 学会 / 43,555 本（`data/published/conferences.json`、2027-01-01 確認）。
- 系譜は品質 manifest で fail closed。表示対象・blocked のテーマ・学会の件数と tier は公開中の `lineage-quality-v1.json`（作り直しのたびに as_of が進む）を正本とする。

---

*最終更新: 2027-01-02（先出し #1158 の API 2 本と KV `theme_fresh` を追加。前回 2027-01-01: 新しいテーマの依頼を Cloudflare に流す経路 #1108 を反映: 鍵 `theme_route`・`/api/theme-route/*`・台帳から答える状態の API・Cron 2 本・止める一覧。`canary` の 3 件が合格し、2026-12-31 23:34 JST に鍵を `cloudflare` にして全部の新しい依頼を切り替えた。前回 2026-12-29: `prod-publish` を運用者の仕事に追加（#1084 の merge で本番の公開を開いた。最初の公開は Federated Learning）、#1078 の pages-rollback の受け入れ条件と「本番では未実行」、「本番の状態」に公開の経路を追加。前回 2026-12-28: workflow 27 本・`pipeline-prune-images`・`pipeline-deploy` の push・`cf-shadow-preview`・`PublisherPointer`・`tests.yml` の dry-run を追加。前回 2026-12-27: リポジトリの変数 `PAPERPILOT_REPLAY_SHADOW` と段階 3 の Publisher の運用者の仕事 4 つを追加。前回 2026-12-26: Secrets の表に段階 3 の Publisher の secret・取り込みトークン・`PAPERPILOT_INGEST_SHADOW` を反映。同日: `PUBLISHER_ENABLED=1`・`PAPERPILOT_INGEST_SHADOW=on` を「設定済み」に直す。同日: `queue: max` 8 本・CPU gate を反映。前回 2026-12-24: workflow 25 本・`pages-rollback-apply` を反映。前回 2026-12-23: 切替済みの状態に書き直し、workflow 24 本・`queue: max` の並列依頼・環境変数と Secrets の表を実態に合わせた。2026-10-07: P5 Tier C）*
