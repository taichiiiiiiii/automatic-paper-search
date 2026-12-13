# apps/s2-probe — 使い捨ての送信元実験（design 56 §4.1 段階 0、Issue #724）

**本番の `apps/api`（`paperpilot-themes`）とは別物。実験が終わったら削除する。** 本番の Pages / Worker の
deploy workflow はこのパッケージを参照しない（`pages*.yml` の `paths:` に入っておらず、契約テストで固定）。`package.json` に `test` script を置かず `test:probe` にしてあるのは、`pnpm -r test` を数える pages-release の no-skip gate を変えないため（CI は `tests.yml` の専用 step で実行）。

目的: S2 の 429 が送信元（GitHub runner = 腕 G / Cloudflare Worker = 腕 C）で変わるかを、同じ鍵・同じ間隔・
同じ要求で測る（design 55 §6）。同じ Worker から arXiv HTML と OpenAlex の到達性も調べる。
**診断のみ。結果を「両方から送って処理量を倍にする」根拠にしない。**

## 守ること（S2 規約 §5.1）

- 鍵は 1 つ。腕 G と腕 C を**同時に走らせない**（`stage0-probe.mjs` は G の run が `completed` になってから C を開始し、
  C が `done` になってから次の G を dispatch する。Worker 側も同時に 2 本は開始しない = 409）。
- S2: 1.25 秒に 1 要求、**再試行なし**（429 でも次へ）。1 ブロック 96 要求 ≈ 2 分。
- arXiv HTML: 16 秒間隔・6 ページだけ。GitHub 側の run が arXiv を取っていないとき（`stage0-probe.mjs` が確認）。
- OpenAlex: 36 件、1 秒間隔、singleton 検索（0 credit）。鍵があれば `Authorization: Bearer`（パイプラインの `openalexGate` と同じ）、なければ keyless。
- 本番の S2 / arXiv を使う run（theme-on-demand・regen・conference・collect・theme-feeds）が動いている間は始めない（スクリプトが拒否する）。

## エンドポイント（すべて `Authorization: Bearer <PROBE_TOKEN>`）

| | |
|---|---|
| `POST /start?arm=C&kind=s2\|arxiv\|openalex` | alarm で 1 要求ずつ送る。実行中なら 409。`s2` は `S2_API_KEY` が無いと 400 |
| `GET /results` | `{meta, summary, rows}`（status・`retry-after`・`x-ratelimit-*`・`cf-ray`・所要時間。本文は読まず cancel） |
| `POST /stop` | 実行中の run を止める |

要求の中身（96 件の arXiv id・URL・User-Agent）は `shared/` で腕 G と共有。id は公開テーマ
`semantic-segmentation`（35）＋`neural-radiance-fields`（61）の `arxiv_id`（被引用数の降順）で固定。

## deploy（オーナーの承認後に実行。Free プラン）

```sh
. ~/.hermes/scripts/node22.sh
cd apps/s2-probe
pnpm exec wrangler deploy                  # name: paperpilot-s2-probe、SQLite DO（new_sqlite_classes）
```

### secret の登録（オーナーが自分で入力する。値をチャット・コミット・ログに出さない）

```sh
cd apps/s2-probe
openssl rand -hex 32 | pnpm exec wrangler secret put PROBE_TOKEN   # 手元の PROBE_TOKEN にも同じ値を（別途控える）
pnpm exec wrangler secret put S2_API_KEY          # S2 の鍵（GitHub の PAPERPILOT_S2_API_KEY と同じもの）
pnpm exec wrangler secret put OPENALEX_API_KEY    # 任意。無ければ keyless
```

（ダッシュボードの Workers → paperpilot-s2-probe → Settings → Variables and Secrets でも可。）
腕 G は既存の GitHub secret `PAPERPILOT_S2_API_KEY` を使う（新しい secret は不要）。

## 実行

```sh
export PROBE_URL=https://paperpilot-s2-probe.<account-subdomain>.workers.dev
export PROBE_TOKEN=...            # 上で登録した値
node apps/s2-probe/scripts/stage0-probe.mjs s2    # G→C→G→C→G→C（各 2 分、間 3 分、計 約 30 分）。表と JSON を stdout へ
node apps/s2-probe/scripts/stage0-probe.mjs aux   # arXiv HTML 6 件 → OpenAlex 36 件（腕 C のみ）
```

腕 G の workflow `stage0-s2-probe.yml` は `workflow_dispatch` の要件で default branch（develop）にある必要があるため、
この PR のマージ後に使える。`workflow_dispatch` のみ・`permissions: {}`（job は `contents: read`）・再試行なし。

判断の目安（design 55 §6）: 3 対すべてで C の 429 率が G より 20 ポイント以上低い → 段階 2 に進む価値あり。差が無い・揺れの中 → S2 は送信元の問題ではない。

## 撤去（実験の後すぐ）

```sh
cd apps/s2-probe
pnpm exec wrangler delete paperpilot-s2-probe     # Worker・Durable Object・secret がまとめて消える
```

その後、リポジトリから `.github/workflows/stage0-s2-probe.yml`・`apps/s2-probe/`・
`apps/pipeline/test/workflows/helpers.ts` の `EXPECTED_WORKFLOW_FILES` の 1 行を削除する PR を出す（Issue #724 のチェックリスト）。
