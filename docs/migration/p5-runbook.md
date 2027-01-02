# P5 切替手順書（runbook）

この文書は `p5-plan.md`（2026-10-10 に削除、git の履歴にある） §6（6.1 KV の値、6.2 手順、R-B の戻し方）を、作業者が上から順に進められるチェックリストにしたものです。順序は §9（Tier C の前倒し）に合わせて組み直しました。コマンドとパスは、リポジトリの tree か、名前を書いた commit にあることを確かめています。§6 とコードが食い違う箇所はコードに合わせ、「（計画とコードの差）」と書きました。

## この版の前提（§9 の要約）

- ブランチ `p5/consolidate` は、次をすでに含みます。
  - `83a7551` = commit B（`dataMove apply --confirm-delete docs/daily/papers.json` の結果。データを `data/{published,state,inputs,config}` へ移し、layout を p5 にし、`.github/workflows-p5` を `.github/workflows` へ移した）。
  - `24cf1c1` = Tier C の削除（`paperpilot/` の Python、`pyproject.toml`、`uv.lock`、Docker、`containers/`、`tools/`、`.github/scripts/`、`worker/`、ルートの `wrangler.jsonc`、`wrangler.legacy-rollback.jsonc`）。
  - そのあとのテスト・修正・文書の commit（`c57fb7f`、`4a33025`、`5e67d51`、`988579a`、`de597a9`）。`c57fb7f` で `legacy/gh-pages-site/` も消え、旧ページの一覧は `legacy/redirect/paths.json` に固定されました。
- だから「Merge B を停止中に作る」と「観察の後に Tier C」は、なくなりました。B と C は 1 つの merge commit（以下 `<mergeB>`）で develop に入ります。
- develop の本番は、まだ旧 `worker/`（Workers Builds、root directory `/`、ルートの `wrangler.jsonc`）と、Python の workflow と GitHub Pages で動いています。develop には `apps/` も `package.json` もありません。
- 旧 Worker へ戻す材料（`worker/rollback-entry.ts` と `wrangler.legacy-rollback.jsonc`）は、`feat/ts-migration`（`c88c966`）と `0d85e50`・`83a7551` にだけあります。`<mergeB>` の後の develop にはありません。

新しい順序:

1. P0 前提（ユーザー作業）
2. P1 オフライン確認（`p5/consolidate`）
3. P2 リハーサル（プレビュー）
4. P3 Merge A（`feat/ts-migration` → develop。動作は変わらない）
5. Phase W（Worker を `apps/api` に切り替える）
6. 切替の準備（停止の前）
7. 切替（`p5/consolidate` を merge commit で取り込む = B + C）
8. 観察と、Worker を戻せる期間の終わり

> **値（2026-10-09 確定）**: Pages プロジェクト `paperpilot`、公開 origin `https://paperpilot.pages.dev`、本番ブランチ `production`（プロジェクトの `production_branch` と照合済み）。値の置き場所は `packages/core/src/site/config.ts` と `.github/workflows/pages-release.yml`・`pages-rollback.yml` の env。

## 記号

- ☐ ユーザーの作業、またはユーザーの承認が要る手順。
- ✔ 確認点。通るまで次へ進まない。
- ↩ その手順の戻し方。
- 「（要確認）」 まだ確かめていない点。実行前に、今の Cloudflare／GitHub の挙動やコマンドを確かめる。

## コマンドの前提

- リポジトリのルートで実行します。Node 22 と pnpm 10.34.6 を使います。
- `dataMove` は `pnpm exec tsx apps/pipeline/src/release/dataMove/cli.ts`、`release/cli.ts` は `pnpm exec tsx apps/pipeline/src/release/cli.ts` の略です。
- `dataMove` の各サブコマンドは stage するだけで、commit はしません。`git diff --cached` を見てから、自分で commit します。
- `dataMove rehearse` は B の前の tree 用です（clone に `apply` をかける）。B が済んだこの branch では使いません。
- wrangler はルートには入っていません（`apps/api` の devDependency、4.147.0）。この文書では次の形で呼びます。
  - `pnpm --filter @paperpilot/api exec wrangler …`（作業ディレクトリが `apps/api` になる。ファイルのパスは `"$PWD/…"` のように絶対パスで渡す）。
  - 旧 Worker の設定を使うときだけ、ルートから `./apps/api/node_modules/.bin/wrangler … -c wrangler.legacy-rollback.jsonc`（`feat/ts-migration` の checkout で）。
- wrangler 4 の `kv` コマンドは、既定でローカルに書きます。本番に書くときは必ず `--remote` を付けます。

---

## 6.1 KV の値（本番 namespace `3e11d3e73dae42a8b94f06a9fa9de19f`）

書き込みと読み戻しは次の形です。

```
pnpm --filter @paperpilot/api exec wrangler kv key put --namespace-id=3e11d3e73dae42a8b94f06a9fa9de19f <key> <value> --remote
pnpm --filter @paperpilot/api exec wrangler kv key get --namespace-id=3e11d3e73dae42a8b94f06a9fa9de19f <key> --remote --text
```

- preview の origin や `<hash>.<project>.pages.dev` の origin は、決して許可リストに入れません。
- 値を変えるたびに `/api/health` を見ます。

| キー | Phase W | 切替 手順 1 | 切替 手順 4 | 手順 8 の後 | 観察の後 |
|---|---|---|---|---|---|
| `accepting` | `"true"` | `"false"` | `"false"` | `"true"` | `"true"` |
| `origin_allowlist` | `["https://taichiiiiiiii.github.io"]` | 同じ | `+ "https://paperpilot.pages.dev"` | 同じ | `["https://paperpilot.pages.dev"]`（転送ページが動いたら GitHub Pages を外す） |
| `namespace_tag` | `"paperpilot-themes-production"` | | | | |

`theme_route`（新しいテーマの依頼の行き先、#1108）は切替の後に足した鍵。今の値は `{"v":1,"mode":"cloudflare"}`（2026-12-31 23:34 JST から）。無ければ `github`。値と手順は「運用: 新しいテーマの依頼を自動で Cloudflare に流す経路」。

`theme_fresh`（新しいテーマをサイトに出る前に見せるか、#1158）も後から足した鍵。無い・読めない・形が違うときは切。値と手順は「自動 11」。

`planned_pause`（受付をわざと止めた印、#1204）も後から足した鍵。見張りだけが読む。**2027-01-02 17:16 JST から `accepting` は `false`**（オーナーの決定）。形と手順は「運用: 新しいテーマの受付をわざと止める・再開する」。

---

## P0 前提（☐ ユーザー作業、デプロイなし）

1. ☐ Cloudflare Pages のプロジェクトを作る（Direct Upload）。本番ブランチ名を決める（39 §10-1）。独自ドメインを使うか決める（判断待ち 3）。決まった origin を正確に報告する。A5 に入れる。
2. ☐ Pages 用のトークンを作る。GitHub environment を 2 つ作る。
   - `cloudflare-pages-deploy`（develop のみ、secrets あり）
   - `cloudflare-pages-production`（secrets なし）
3. ☐ `paperpilot-themes` の Workers Builds（**Merge A の前に**）:
   - 今の root directory、build command、deploy command、Node のバージョン、環境変数を記録する。
   - 環境変数 `NODE_VERSION=22` を入れる。`PNPM_VERSION=10.34.6` も入れてよい。Merge A でルートに `pnpm-lock.yaml` ができると、Workers Builds は build command の前に `pnpm install --frozen-lockfile` を自動で実行します。既定の Node は 24 です（R1）。`SKIP_DEPENDENCY_INSTALL` は入れない。
   - Settings > Build > Branch control の「Enable Preview Builds」を切る（39 §10-4、R16）。
   - `p5/consolidate` と `feat/ts-migration` はすでに push 済みです。この 2 つのブランチのビルドが Workers Builds の履歴にないことを確かめる（要確認）。
4. ☐ develop のブランチ保護の必須チェック名を確かめる（R17。`tests.yml` の job `test`）。`.codex/` と Codex/Qwen 文書を残すか決める（判断待ち 8 → 2026-10-11 に削除と決定）。`docs/daily/papers.json` の削除を確定する（B に含まれています）。
5. ☐ Pages プロジェクトの設定: Web Analytics の自動挿入を切る。独自ドメインなら、そのゾーンの Rocket Loader と email obfuscation も切る。
6. ☐ この順序（§9）で進めることを承認する。特に、切替の merge で `worker/` と Python が develop から消えること。

---

## P1 オフライン確認（`p5/consolidate`）

| 項目 | 状態 |
|---|---|
| `feat/ts-migration` の `0d85e50` で test・typecheck・biome・web build・`validate bundle`・rehearse・format-only・A11 | 完了（p5-plan.md §8） |
| `dataMove verify 0d85e50 83a7551`（B 単体） | 0 で終わることを確かめた（2026-10-08、scratch clone） |
| `p5/consolidate` の HEAD で test・typecheck・biome・web build・`validate bundle` | PR の前にやり直して記録する |
| A5（本当のプロジェクト名と origin） | 未完。P0-1 の値待ち |
| A12（この文書） | 仮の印のまま。A5 の値で埋める |
| 各変更セットの `/code-review` | §8 に記録なし。PR の前に確認 |

コマンド:

```
pnpm install --frozen-lockfile
pnpm exec biome check .
pnpm -r typecheck
pnpm -r test
pnpm --filter @paperpilot/web build
pnpm exec tsx apps/pipeline/src/release/cli.ts validate bundle apps/web/out
pnpm exec tsx apps/pipeline/src/release/dataMove/cli.ts verify 0d85e50 83a7551
```

✔ 次も 0 件:

```
git ls-files paperpilot
git ls-files '*.py' ':!.codex'
git ls-files docs ':!docs/design' ':!docs/migration' ':!docs/research' ':!docs/QWEN_IMPLEMENTER.md'
```

- `dataMove verify <mergeB>^1 <mergeB>` は使えません。C が `legacy/gh-pages-site/` を消したので、B だけの形と合わず、必ず 0 以外で終わります。B の確認は、B の commit だけ（`83a7551`、作り直したときはその commit）に対して行います。

✔ すべて緑。`verify` の出力を PR に添付している。

---

## P2 リハーサル（☐ 承認、ユーザーの手元の wrangler だけ）

1. ☐ `p5/consolidate` から `apps/web` をビルドし、marker を書く。データはもう `data/` にあるので、`apply` は要りません。
   - develop に B の後の data commit がある場合は、先に「切替の準備」手順 3b で作り直したブランチから作る。

   ```
   pnpm --filter @paperpilot/web build
   SOURCE_SHA="$(git rev-parse HEAD)" RELEASE_KIND=normal REQUEST_ID= pnpm exec tsx apps/pipeline/src/release/cli.ts marker apps/web/out
   ```

   - `marker` が読む env は `SOURCE_SHA` / `RELEASE_KIND` / `REQUEST_ID` です。`RELEASE_KIND` は `normal` か `rollback` です（`release/cli.ts`）。ここでは `normal`。
2. ☐ 本番ではないブランチに上げる。プレビュー URL ができます。Cloudflare Access は任意です。

   ```
   pnpm --filter @paperpilot/api exec wrangler pages deploy "$PWD/apps/web/out" --project-name=paperpilot --branch=rehearsal
   ```

3. ☐ smoke を通す。値は `.github/workflows/pages-release.yml` と同じです。

   ```
   pnpm exec tsx apps/pipeline/src/release/cli.ts validate smoke https://rehearsal.paperpilot.pages.dev "$(git rev-parse HEAD)" --expect-bytes apps/web/out --expect-404 /__pp_smoke_missing__/ --expect-redirect /iclr-2026/lineage.html=/iclr-2026/lineage/
   ```

4. ☐ ブラウザで全種類のページを見る。CSP のコンソールエラーがないこと。テーマ投稿フォームは 403 か縮退表示になります。プレビューの origin は許可していないので、これで正常です。
5. Pages の rollback API（`POST …/deployments/{id}/rollback`）は本番のデプロイだけが対象です。プレビューでは試せません。応答の `result.id` が新しい id か、戻し先の id かは未確認です（要確認）。最初に `pages-rollback.yml` か `release/cli.ts cf-rollback` を使ったときに記録する。

✔ smoke が通る。
↩ ダッシュボードでプレビューのデプロイを消す。

---

## P3 Merge A（☐ 承認）

目的: develop に `apps/api` と pnpm workspace を入れる。Phase W を切替より前に、別の手順として行うためです。中身は `feat/ts-migration`（`worker/`、Python、`.github/workflows-p5/` を含む）なので、本番の動作は変わりません。

1. ✔ `p5/consolidate` の土台が feat に含まれている。

   ```
   git fetch origin
   git merge-base --is-ancestor 0d85e50 origin/feat/ts-migration && echo ok
   ```

2. ☐ `feat/ts-migration` → develop の PR を **merge commit** で取り込む（以下 `<mergeA>`）。

✔ 確認:
- Python の `tests.yml` が緑。
- Python の `pages.yml` が GitHub Pages を出し直す（`docs/design` と `docs/migration` が変わったため）。転送ページの手順までは `docs/migration/*` が GitHub Pages に出ます。小さな露出として受け入れる（R12）。
- Workers Builds のログ: Node 22 で `pnpm install --frozen-lockfile` が通り、旧 Worker（ルートの `wrangler.jsonc`）が再デプロイされている（R1）。ビルドが失敗しても、今の版が動き続けます。直してから先へ進む。
- `Origin: https://taichiiiiiiii.github.io` と既存テーマで `curl -X POST` すると `status: exists` が返る。dispatch は起きない。

↩ 次で戻す。ほかは何も変わっていません。

```
git revert -m 1 <mergeA>
```

---

## Phase W: Worker を apps/api に切り替える（☐ 各手順、`<mergeA>` の後の develop で）

- **W1.** ☐ KV に書く: `accepting=true`、`origin_allowlist=["https://taichiiiiiiii.github.io"]`、`namespace_tag`（値は 6.1 の表）。`kv key get --remote` で読み戻す。
- **W2.** ☐ 手元で本番設定の dry-run を通す。旧 Worker へ戻す設定もバンドルできることを確かめる（develop の checkout で。`wrangler.legacy-rollback.jsonc` は `<mergeA>` で develop に入っています）。

  ```
  pnpm --filter @paperpilot/api exec wrangler deploy --dry-run --outdir "$TMPDIR/api-dry"
  ./apps/api/node_modules/.bin/wrangler deploy --dry-run --outdir "$TMPDIR/legacy-dry" -c wrangler.legacy-rollback.jsonc
  ```

- **W3.** ☐ Workers Builds の root directory を `apps/api` にする（39 §10-7）。
  - install は自動です（ロックファイルがあると `pnpm install --frozen-lockfile`）。ルートが `apps/api` でも workspace 全体が入るかは、ビルドログで確かめる（要確認）。
  - build command は空でよい。自分で `pnpm install` を書くと二重になります。
  - deploy command は既定の `npx wrangler deploy`（`apps/api/wrangler.jsonc` を読む）。
  - `NODE_VERSION=22` が残っていることを確かめる。そのうえで最新のビルドを再実行する。
  - **root を `/` のままにして、ルートの `wrangler.jsonc` を `apps/api` に向ける案は、もう使えません。** 切替の merge でルートの `wrangler.jsonc` が消えるためです。
- **W4.** ✔ 確認:
  - `GET /api/health` が `{accepting:true, dispatch_mode:"live", pat_configured:true, kv_namespace_tag:"paperpilot-themes-production"}` を返す（#1108 の後は `theme_route`・`theme_route_key` も付く。鍵が無ければ `github`・`missing`）。
  - GitHub Pages の origin で OPTIONS を送ると、ACAO が完全一致し、`Vary: Origin` が付く。
  - 知らない origin は 403。
  - 既存テーマの POST は `exists`。
- **W5.** ☐ **旧**サイトのフォームから、本物の新しいテーマを 1 件送る。`queued` が返る。Python の `theme-on-demand` workflow が動き、GitHub Pages が更新される。
- `apps/api/wrangler.jsonc` は `migrations`（`v1`、`new_sqlite_classes: ["QuotaCounter"]`）のままにする。Worker を戻せる期間が終わるまで、DO の `exports` 形式に移さない。移すと、旧 Worker にも以前の版にも戻れなくなります。

### ↩ W（切替の前）

1. すぐに `accepting=false` にする（安全側で止める。60 秒以上待つ）。
2. 次のどちらかで戻す。
   - Workers の version rollback で、以前の apps/api の版に戻す（DO migration の後の版だけ）。

     ```
     pnpm --filter @paperpilot/api exec wrangler rollback <version-id>
     ```

     **注意（#1108）**: Cron の時刻は版ではなく Worker に付くので、`wrangler rollback` では戻らない。#1108 の Cron の守り（`src/watchdog/cron.ts`）より前の版には戻さない。5 分ごとの Cron が登録されていると、毎日の仕事が 5 分ごとに動く。それより前に戻したいときは revert の PR で前に進める。

   - 旧 Worker を出し直す（`QuotaCounter` は stub、migration `v1` は同じ）。develop の checkout のルートで:

     ```
     ./apps/api/node_modules/.bin/wrangler deploy -c wrangler.legacy-rollback.jsonc
     ```

3. DO 導入前の素の `worker/` には**戻さない**。Cloudflare は DO migration より前の版への version rollback を拒否します。クラスのない `worker/` を出し直すと失敗します。
4. 旧 Worker を出し直した後は、次の develop への push で `apps/api` が出し直されないようにする。例: root directory を `/` に戻し、deploy command を `npx wrangler deploy -c wrangler.legacy-rollback.jsonc` にする（要確認）。root `/` と既定の deploy command（ルートの `wrangler.jsonc`、DO クラスなし）の組み合わせには戻さない。公式に書かれていていちばん確実なのは、Settings → Builds → Disconnect でビルドを止める方法（設定を控えてから。手順は「↩ Worker（`<mergeB>` の後）」の 5）。この時点の旧 Worker は、データ移動の前なので manifest の場所と CORS（GitHub Pages）がそのまま合う。

---

## 切替の準備（停止の前。☐ push と PR だけ）

1. ✔ Phase W が済み、Workers Builds の root directory が `apps/api` である。
2. ✔ P1 のコマンドが `p5/consolidate` の HEAD で緑。
3. B が古くなっていないか確かめる。B（`83a7551`）は `0d85e50` の tree から作られています。develop にその後のデータ commit があると、B はそれを運びません。

   ```
   git fetch origin
   git log --oneline 0d85e50..origin/develop -- docs paperpilot/data paperpilot/output
   git diff --stat 0d85e50 origin/develop
   ```

   - `<mergeA>` 自身と、feat の文書 commit（`docs/design/`、`docs/migration/` だけ）は出てきてよい。2026-10-07 の時点では `0d85e50..c88c966` の差は `docs/design/39-typescript-cloudflare-migration.md` と `docs/migration/p5-plan.md` だけです。
   - **ほかのパスが出たら 3b**。出なければ 3a。

#### 3a. B がそのまま使える場合

develop を `p5/consolidate` に取り込みます。衝突は `docs/design/39-typescript-cloudflare-migration.md` だけのはずです（scratch clone で `<mergeA>` 相当の上に merge して確かめた）。

```
git switch p5/consolidate
git merge origin/develop
git checkout --ours docs/design/39-typescript-cloudflare-migration.md
git add docs/design/39-typescript-cloudflare-migration.md
git commit --no-edit
```

- `--ours` は `p5/consolidate` 側の版です。develop 側の更新が要るなら、手で足す。
- 衝突がほかにも出たら、そこで止まって原因を調べる（B が古いおそれ）。

#### 3b. develop に B の後のデータ commit がある場合（B を作り直す）

B を develop の先端で作り直し、その上に B の後の commit を載せます。`p5/consolidate` 自身は書き換えません。

```
git switch -c p5/cutover origin/develop
pnpm install --frozen-lockfile
pnpm exec tsx apps/pipeline/src/release/dataMove/cli.ts plan
pnpm exec tsx apps/pipeline/src/release/dataMove/cli.ts apply --confirm-delete docs/daily/papers.json
git diff --cached --stat
git commit -m "chore(p5): move data into data/ and flip the layout to p5 (dataMove apply)"
pnpm exec tsx apps/pipeline/src/release/dataMove/cli.ts verify HEAD~1 HEAD
git cherry-pick 83a7551..origin/p5/consolidate
```

- `apply` は develop の tree にある `dataMove`（`<mergeA>` で入った feat の版）で動きます。`83a7551` を作ったものと同じコードです。
- `--confirm-delete docs/daily/papers.json` がないと、`apply` は何も触らずに拒否します（P0-4 で削除を確定してから付ける）。
- B′（書式だけの差）は §8 の時点では不要でした。ここで develop の先端に対して format-only の確認をやり直す（p5-plan.md §8 の手順）。差があれば、B の直後に別のデータだけの commit にする。
- cherry-pick の途中の扱い（要確認。実際の衝突で判断する）:
  - `de597a9` は feat の `c88c966` と同じ文書 commit です。空になったら `git cherry-pick --skip`。`docs/` で衝突したら `p5/consolidate` 側（`--theirs`）を取る。
  - `24cf1c1` / `c57fb7f` の削除と、develop の新しい変更がぶつかったら（modify/delete）、削除を取る（`git rm <path>`）。
  - develop で旧サイトの HTML が増えていた場合、新しい B はそれを `legacy/gh-pages-site/` に移します。`c57fb7f` はその新しいファイルを消しません。残ったら `git rm -r legacy/gh-pages-site`。そのうえで `legacy/redirect/paths.json` に新しいページを手で足す（生成スクリプトはありません。要確認）。
- 以後、この文書の `p5/consolidate` は `p5/cutover` と読み替える。B の確認は `verify <新しい B>^ <新しい B>` で行う。

4. ✔ 3a か 3b の後で、P1 のコマンドと 0 件の確認をもう一度通す。workflow の契約テストが `.github/workflows` を対象に動いている。`/code-review high`。
5. ☐ ブランチを push し、develop への PR を開く。PR の CI（Node 版 `tests.yml`）が緑。必須チェック名が develop の保護と合っている（P0-4）。
6. ✔ `git rev-list --count p5/consolidate..origin/develop` が 0（develop の全部が取り込まれている）。

---

## 切替（Merge B + C）

1. ☐ KV `accepting=false`。
   ✔ `/api/health` が `accepting:false`。そこからさらに 5 分以上待つ。
2. ☐ 5 本の workflow を止める。

   ```
   gh workflow disable theme-on-demand.yml
   gh workflow disable collect-weekly.yml
   gh workflow disable collect-daily-watch.yml
   gh workflow disable regen-themes.yml
   gh workflow disable conference-on-demand.yml
   ```

   - workflow はファイル名で指定します。切替前の旧 workflow は表示名が違うものがあります（`collect-weekly.yml` は "PaperPilot Weekly Deep Survey"、`collect-daily-watch.yml` は "PaperPilot Daily Follow Watch"）。

   ✔ 全 workflow で `gh run list --status in_progress` と `gh run list --status queued` がどちらも空。途中の promoter は安全側に止まります。
3. ✔ 停止の間に、B が古くないことを確かめ直す（準備の手順 3 と 6 をもう一度）。
   - `git log --oneline 0d85e50..origin/develop -- docs paperpilot/data paperpilot/output` に、準備のときになかったデータ commit がない。
   - `git rev-list --count p5/consolidate..origin/develop` が 0。
   - 新しいデータ commit があれば、準備の 3a か 3b からやり直す（停止は続ける）。
4. ☐ KV `origin_allowlist` に `https://paperpilot.pages.dev` を足す。
5. ☐ PR を develop に **merge commit** で取り込む（以下 `<mergeB>`）。squash や rebase は使わない。R-B は `<mergeB>^1` を B の前の tree として使います。
   ✔ 確認:
   - Node 版 `pages.yml` が validate → build → publish（鮮度確認・deploy・smoke の step。#602 より前は admit → deploy → smoke の 3 ジョブ）→ record まですべて緑。
   - `cloudflare-pages-production` に `cf_deployment_id` 付きの GitHub Deployment がある。
   - Node 版 `tests.yml` と `data-audit.yml` が緑。
   - Workers Builds が `<mergeB>` で `apps/api` を出し直し、成功している。ルートの `wrangler.jsonc` が消えても影響がない。
   - `/api/health` はまだ `accepting:false`（本物の POST では確かめない）。
6. ✔ 本番の確認:
   - `apps/web/out/sitemap.xml` の URL をスクリプトで全部叩き、すべて 200。
   - `/__missing__/` が 404。
   - `/iclr-2026/lineage.html?x=1#y` が `/iclr-2026/lineage/?x=1` へ 301。fragment はブラウザが保つ。
   - CSP ヘッダは `frame-ancestors` だけ。全ページに meta CSP がある。
   - ブラウザで見て CSP 違反がない。
   - 新サイトのテーマ投稿フォームが停止中の表示になる。
   - `https://paperpilot.pages.dev` からの preflight で ACAO が返る。
7. ☐ 5 本の workflow を戻す（同じファイル名の Node 版が動きます）。

   ```
   gh workflow enable theme-on-demand.yml
   gh workflow enable collect-weekly.yml
   gh workflow enable collect-daily-watch.yml
   gh workflow enable regen-themes.yml
   gh workflow enable conference-on-demand.yml
   ```

8. ☐ KV `accepting=true`。
9. ☐ **新**サイトから本物の依頼を 1 件だけ送る。Node 版 `theme-on-demand` → promote（tree 自身のコード、web build の関門）→ release → Cloudflare と進む。
   ✔ テーマが見え、記録されている。どこかで失敗したら `accepting=false` にして R-B へ。
10. ☐ `legacy-redirects.yml` を dispatch する（confirm に `REDIRECT`）。旧ページの一覧は `legacy/redirect/paths.json` です。
    ✔ `?q=`、`?theme=`、`#…` 付きの古い URL を抜き取りで開き、正しく着地する。404 の受け皿が動く。
    ☐ Search Console に新しい sitemap を登録する。

## 観察（1 週間程度）

11. 観察:
    - ☐ `collect-weekly`（またはテーマ 1 件の `regen-themes`）と `collect-daily-watch` を、それぞれ 1 回以上承認して動かす。
    - ✔ 各 run が generate → promote → release → record まで通り、`data/state` の更新が commit されている。
    - そのあと ☐ 許可リストから GitHub Pages の origin を外す（6.1 の「観察の後」）。
    - （行わない。戻すのは git、オーナーの決定 2026-12-28、#1082）2 回目以降の本番リリースの後で、`pages-rollback.yml` が使えることを確かめる（`target_sha` は記録済みの成功したデプロイの sha、confirm に `ROLLBACK`）。最初の 1 回は戻し先がありません。rollback API の `result.id` が新しい id かを記録する（要確認）。

## Worker を戻せる期間の終わり（☐ 承認）

12. ☐ 観察が済んだら、旧 Worker へ戻せる期間を閉じると決める。閉じるまでは次を守る。
    - `feat/ts-migration` ブランチを消さない（旧 Worker へ戻す材料は、もうそこにしかない）。
    - `apps/api/wrangler.jsonc` を DO の `exports` 形式に移さない。
13. 閉じた後にできること: `exports` 形式への移行、`feat/ts-migration` の整理。
14. この branch に入っていない §6.3 の残り（要確認）:
    - `CLAUDE.md` と `AGENTS.md` の書き直し（保護ファイル。ユーザーが適用する）。
    - `.codex/` と Codex/Qwen 文書の扱い（判断待ち 8。2026-10-11 に削除済み）。
    - `.pre-commit-config.yaml` は ruff/mypy の hook がなく、汎用の hook だけ残っています。残すかを決める。
    ✔ 完了条件は 39 §8 の P5。`tests.yml` の `.py` 関門（`git ls-files '*.py' ':!.codex'` が 0 件）はこの branch に入っています。

---

## 戻し方

### ↩ R-B（`<mergeB>` の後）

`<mergeB>` は B と C を両方含みます。だから R-B は、データと一緒に Python・`worker/`・旧 workflow・`.github/scripts/` も戻します。

- `dataMove apply --reverse --before <mergeB>^` は**使えません**。`HEAD` が `apply` の結果そのものでないと拒否し、`<mergeB>` は C の削除も含むためです（scratch clone で拒否を確かめた）。
- Python の旧関門（`uv`、`pytest`、`build_pages.py`、`validate-pages-release.sh`）は、`<mergeB>` の後の tree にはありません。revert（4b）で `<mergeB>^1` から戻ってきます。4d はその後でだけ実行できます。手元に `uv` が要ります。
- carry-back → `git revert --no-commit -m 1 <mergeB>` → finish-revert が B + C の merge でも動くことは、scratch clone で確かめました（追加・変更・削除を 1 件ずつ入れた data commit で、結果は「`<mergeB>^1` + 3 件を旧パスに戻したもの」と一致）。

1. ☐ `accepting=false`。
2. `<mergeB>` の後の commit を一覧する。

   ```
   git log --oneline <mergeB>..origin/develop
   git log --oneline <mergeB>..origin/develop -- data/
   ```

3. **`<mergeB>` の後に data commit がない場合**（すぐ戻す場合。手順 7 以降の workflow はまだ何も commit していない）:

   ```
   git revert -m 1 <mergeB>
   git diff --stat <mergeB>^1 HEAD
   ```

   - ✔ 2 行目の差は、`<mergeB>` の後のデータ以外の commit の分だけ。後に commit がなければ空です（scratch clone で空になることを確かめた）。
   - そのあと手順 5 へ飛ぶ（4d の作り直しは要らない。ただし 4d の 6 の関門は、push の前に一度通すとよい）。
4. **`<mergeB>` の後に data commit がある場合**（ふつうはこちら。観察週の後でも R-B はありうるので、`collect-weekly`/`collect-daily-watch`/`regen-themes`/`conference-on-demand` がほぼ必ず動いています）。4a–4d の 4 段で進めます。

   > 注意: 4a と 4c は同じ manifest ファイルを使います。`${TMPDIR:-/tmp}` が変わらないよう、同じシェルで実行します。
   > 始める前に `git status --porcelain` が空であること。carry-back は汚れた作業ツリーを拒否します。

#### 4a. carry-back（`data/**` がまだある間に、最初に）

```
pnpm exec tsx apps/pipeline/src/release/dataMove/cli.ts carry-back --since <mergeB> --manifest "${TMPDIR:-/tmp}/carry-back.json"
```

- 変わったパスは `HEAD` から読みます。`git revert` の後では読むものが残りません。だから最初に行います。
- `<mergeB>` の後の `data/**` の追加・変更・削除を、逆向きの rule 表で旧パス（`paperpilot/…`/`docs/…`）に再現します。
- `--manifest` は必須です。上の具体的なパスを使います（手元では `$RUNNER_TEMP` が未設定で、`/carry-back.json` になってしまう）。
- 次の場合は、index に触らず全体を拒否します。
  - 変わったパスに旧パスの対応がない。例: `<mergeB>` の後に新しくできた `data/config/conference-copy/<slug>.json`（p5 にしかない）。手で片付けてからやり直す。
  - `<mergeB>` の後の変更が、収集設定の `moveEdit` キーに触れている。
  - manifest を書けない。
- そのあと、必ず次の形で、単独の commit にします。間に何も挟まない。`git add -A` は使わない。

  ```
  git commit --no-verify --allow-empty -m "rollback: carry back data since B"
  ```

  - `--allow-empty` は必須です。削除だけの carry-back は何も stage しません（B が旧パスをすでに消しているため）。素の `git commit` では commit ができず、4c が拒否します。この場合 carry-back は "nothing is staged" と表示します。
  - `--no-verify` も必須です。`.pre-commit-config.yaml` の `check-added-large-files --maxkb=500`、`end-of-file-fixer`、`trailing-whitespace` は、戻したデータを除外していません。戻したカタログ（例 `docs/<conf>/papers.json`）は 500 KB を超えることが多く、ほかの 2 つは末尾の空白や改行を書き換えます。どちらでも、commit の中身が carry-back が stage したものとずれ、4c の `[carry-back-incomplete]` で拒否されます。
  - この手順の carry-back commit は、4a も 4c の対処も、すべて `git commit --no-verify --allow-empty` です。
- ツールは自分では commit しません。`git diff --cached` を見てから、自分の名前で commit します。

**4a の途中で `git` 自体が失敗した場合**（例: いくつか stage した後で `git update-index`/`git checkout` が失敗）:

- `git reset --hard` は使わない。作業ツリーのほかの未 commit の作業を消すおそれがあります。
- `git reset --keep HEAD` も使わない。index を空にするだけで、作業ツリーはそのままです（新しい旧ファイルは untracked、変更したファイルは変更のまま）。`git status --porcelain` が空になりません。
- 代わりに次を実行します。

  ```
  git diff --cached --name-only -z | xargs -0 git restore --staged --worktree --
  ```

  - carry-back は始める前に作業ツリーがきれいなことを確かめます。だから 4a の前の index は空でした。いま stage されているのは 4a 自身が stage したもの（の途中まで）だけです。`--staged` と `--worktree` を一緒に付けると、両方を `HEAD` から戻します。`HEAD` にないパス（新しい旧ファイル）は消えます。
  - manifest に載っている `legacyPath` を全部並べる方法は使わない。途中で届かなかったパスは `HEAD` にも index にもなく、`git restore -- <そのパス>` が "did not match any file(s) known to git" で失敗し、何も戻しません。
- そのあと、carry-back が書いた manifest ファイルを消す。`git status --porcelain` が空なのを確かめる。きれいな状態から 4a をやり直す。

#### 4b. 構造の revert（必ず `--no-commit`）

```
git revert --no-commit -m 1 <mergeB>
```

- `<mergeB>` 自身の差を戻します: rule 表の移動、`LAYOUT_MODE` の切替、workflow の入れ替え（Node 版は `.github/workflows-p5/` へ戻り、Python 版が `.github/workflows/` に戻る）、`.gitignore`/`.lighthouserc.json`、そして C の削除（`paperpilot/`、`pyproject.toml`、`uv.lock`、`worker/`、ルートの `wrangler.jsonc`、`wrangler.legacy-rollback.jsonc`、`.github/scripts/` など）。
- 衝突で終了コード 1 になることがあります。**手で解決しない。** fixture の回帰テストと scratch clone で見た結果は次のとおりです。
  - **削除は衝突する**: `<mergeB>` の後の削除は rename/delete の `DU` になり、B の前のファイルを生き返らせようとする。
  - **変更はふつう衝突しない**: ただし同じ blob どうしの rename の組み合わせは任意なので、後の変更が、衝突なしで別の旧ファイルに混ざることがある。
  - **追加は衝突しないことがある**: ただし p5 側のコピーが `data/` の下に追跡されたまま残る。

#### 4c. finish-revert

```
pnpm exec tsx apps/pipeline/src/release/dataMove/cli.ts finish-revert --manifest "${TMPDIR:-/tmp}/carry-back.json"
```

- 全データパスを、manifest と B の前の tree（`<mergeB>^1`）が決める内容にします（§5.2）。stage だけします。C が消したパスも `<mergeB>^1` の内容に戻ります。
- 拒否されたら、メッセージが原因を示します。次の対処はどれも本物の commit を消しません。

**`[no-carry-back-commit]`** — `HEAD` がまだ carry-back を実行した commit のまま。4a の commit ができていません。reset するものはありません。**manifest の中身で対処が変わります（取り違えない）。**
- manifest が**削除だけ**の場合: 4a は本当に何も stage していません。

  ```
  git revert --abort
  git commit --no-verify --allow-empty -m "rollback: carry back data since B"
  ```

  （`git revert --abort` は revert が進行中のときだけ）。そのあと 4b と 4c をやり直す。
- manifest に**追加か変更が 1 件でもある**場合: carry-back は中身を stage していました。4a の `git commit` が実行されなかった（忘れた、または pre-commit hook に拒否された）だけです。`git revert --abort` は**その stage を捨てます**。そのあとの `--allow-empty` commit には何も入りません（そうすると下の `[carry-back-incomplete]` になる）。次の順で行います。
  1. `git revert --abort`（revert が進行中のときだけ）。
  2. **先に 4a をやり直す**（`data/**` はまだあるので、同じ中身がもう一度 stage される）。

     ```
     pnpm exec tsx apps/pipeline/src/release/dataMove/cli.ts carry-back --since <mergeB> --manifest "${TMPDIR:-/tmp}/carry-back.json"
     ```

  3. `git commit --no-verify --allow-empty -m "rollback: carry back data since B"`。
  4. 4b と 4c をやり直す。

**`[carry-back-incomplete]`** — `HEAD` は正しい親の上の carry-back commit で、余計なものもない。しかし manifest の全エントリの中身を持っていない（例: 追加・変更のある manifest なのに空 commit を作った）。何も変更されていません。対処は上の 2 つ目と同じです: 進行中なら revert を abort、今の `HEAD` から 4a をやり直す（新しい manifest）、`--no-verify --allow-empty` で commit、4b と 4c をやり直す。

**`[revert-auto-committed]`** — revert を `--no-commit` なしで実行した。ツールは `HEAD` が carry-back commit の直上にある `<mergeB>` の revert commit だと確かめています。その revert commit だけを落とします（`--keep` はローカルの変更を捨てずに拒否する。`git reset --hard` は使わない）。

```
git reset --keep HEAD^
```

そのあと 4b を `--no-commit` でやり直し、4c。

**`[commits-in-between]`** — `HEAD^` が carry-back を実行した commit ではない。**reset しない**（間の commit は本物の作業かもしれない）。進行中なら `git revert --abort`。今の `HEAD` から 4a をやり直す（新しい manifest。すでに中身を持つ旧パスへの carry-back は何も stage しないので、4a はいつも `--allow-empty`）。そのあと 4b と 4c。

**`HEAD changes path(s) the manifest does not name`** — `HEAD` が carry-back commit ではない。
- メッセージに「`HEAD` は carry-back commit のない B の revert commit に見える」と付いている場合:
  - （計画とコードの差）§6.2 は「`git reset --keep HEAD^`、`git commit --no-verify --allow-empty`、4b と 4c をやり直す」とだけ書いています。コードの案内は manifest の中身で分かれます。こちらに従います。
  - manifest が削除だけ: `git reset --keep HEAD^` → `git commit --no-verify --allow-empty -m "rollback: carry back data since B"` → 4b（`--no-commit`）と 4c をやり直す。
  - manifest に追加か変更がある: `git reset --keep HEAD^` → `dataMove carry-back --since <mergeB> --manifest <同じファイル>` をやり直す → `git commit --no-verify --allow-empty -m "rollback: carry back data since B"` → 4b（`--no-commit`）と 4c をやり直す。
- そうでなければ、何かする前に `git show HEAD` を確かめる。

**データパスの外の衝突**（例: B が書き換えた `.gitignore` の行を、`<mergeB>` の後にも直していた）— 手で解決し、4c をやり直す。

**B が `data/` の外へ移したファイルの、`<mergeB>` の後の変更**（`apps/web/static/assets/` の 3 つの head asset）— finish-revert は `path(s) B moved outside data/ changed after B` で拒否します。carry-back commit の中で、手で旧パスに戻す。そのあと 4b と 4c をやり直す。`legacy/gh-pages-site/` は C で消えたので、ここには当てはまりません。

**commit の前に、revert のデータ以外の半分を見る。** finish-revert が持つのはデータパスだけです。ほかの `<mergeB>` の後の変更は `git revert` 自身がまとめています。

```
git diff --cached --stat <mergeB>^1 -- . ':!data' ':!docs' ':!paperpilot/data' ':!paperpilot/output'
```

- B の前の tree に対して、`<mergeB>` の後のどの編集が残るかを示します。C の削除は `<mergeB>^1` に戻るので、ここには出ません。
- 特に、`<mergeB>` の後に**動いている Node 版 workflow**（`.github/workflows/<name>.yml`）を直していた場合、その修正は同じ名前の旧 workflow に黙って混ざります。一方、`.github/workflows-p5/<name>.yml` は `<mergeB>^1` の中身（feat の版）に戻り、修正を失います。次で一覧し、旧 workflow に当てはまらない修正は旧 workflow から外す。

  ```
  git log --oneline <mergeB>..HEAD -- .github/workflows
  ```

- 次の切替をするときは、`.github/workflows-p5/` に入れ直すのではなく、`p5/consolidate`（または `p5/cutover`）を develop の先端で作り直し、その修正を載せる（要確認）。
- そのあと 1 回だけ `git commit` する。finish-revert が空の `data/…` ディレクトリを作業ツリーに残すことがありますが、untracked で無害です。

#### 4d. B 自身の 2 つの削除と、旧サイトの派生物

ここから先は、4b で戻った Python のコードを使います。手元に `uv` が要ります。

B 自身の 2 つの削除は `<mergeB>^1` の状態で戻ります。
- `docs/search-index.json`（v1）は旧レイアウトに必要です。`"legacy"` では `searchIndex.ts` が v1 を書き、ないと `--check` が ENOENT になります。Python の `build_search_index.py` が書き、`paperpilot/tests/test_published_assets_are_parseable.py` と `test_landing_s0.py` が出荷物を読みます。`docs/assets/search.js` は v2 を読むので v1 は互換用ですが、旧の検査が要求します。
- `docs/daily/papers.json` は B の規則（ユーザー確認済み、§5.1、R19）だけで消えたものです。B の前の tree の一部なので、素の revert で戻ります。次の切替でもう一度削除を確定します（P0-4）。

これで tree は「B の前の tree + `<mergeB>` の後の全変更を旧パスに置いたもの」になります。ただし `<mergeB>^1` の v1 と、旧 Python サイトがそこから作る派生物は、戻したカタログより古いままです。旧の tree で、旧サイトだけの派生物を**全部**、次の順で作り直します。結果は revert とは別の**データだけの commit 1 つ**にします（revert を読みやすく保つため）。

1. **最初に、どのビルドよりも前に**: `<mergeB>` の後に新しくできた学会が `papers.json` 付きで戻り、旧の `index.html`/`paper-links.html` がない場合は、旧ページを手で作る。`test_catalog_nojs_fallback.py` は `index.html` のない学会を飛ばすので、放っておくと `conferences.json` からリンクされたまま旧サイトで 404 になります。p5 側で作ったときと同じ `--conference`/`--display`/`--lede` を使います。2 と 3 はこのページが先にあることを前提にします。

   ```
   uv run python -m paperpilot.scripts.scaffold_conference_page --conference <slug> --display "<display>" --lede "<lede>"
   ```

   - 呼び出し方はスクリプト自身の Usage（`<mergeB>^1` の `paperpilot/scripts/scaffold_conference_page.py`）に合わせました。3 つの引数はすべて必須です。
2. `--conference` を付けずに全学会を作り直す。各学会の `papers.json`/`paper-links.html`、`conferences.json`、学会ごとの abstract shard を一緒に作り直します。`--conference` だけのビルドでは `conferences.json` が古いまま残ります。正当な削除で縮小の関門が止めたら、該当の `--allow-shrink-for <conf>`/`--allow-shrink` を付ける（通常の流れと同じ）。関門そのものを不具合扱いしない。

   ```
   uv run python -m paperpilot.scripts.build_pages
   ```

3. **正となる**作り直し（旧サイトが実際に出すもの）。`docs/search-index.json`（v1）、`docs/search-index-v2.json`、`docs/search-paper-ids-v1/` の shard を、2 の `papers.json` から一緒に書きます。

   ```
   uv run python -m paperpilot.scripts.build_search_index
   ```

4. **検査だけ。ここでは書かない。** `searchIndexCli` の書き込み（legacy モード）は 3 と同じものを TS の移植で作るもので、本番の経路ではありません。この手順は、TS 移植が Python の結果とバイト単位で一致することの確認です。0 以外で終わったら移植の退行として調べる。TS 移植を直す。`searchIndexCli` に 3 の出力を上書きさせて「解決」しない。

   ```
   pnpm exec tsx apps/pipeline/src/release/derived/searchIndexCli.ts --check
   ```

5. 資産のバージョンと sitemap の検査。

   ```
   uv run python -m paperpilot.scripts.sync_asset_versions --check
   uv run python -m paperpilot.scripts.build_sitemap --check
   ```

   - 1 で学会ページを作った場合は、先に `--check` なしで両方を 1 回ずつ書き込みで実行し、そのあと `--check` で確かめる（作ったページで資産参照と sitemap が変わるため）。
   - そうでなければ、すぐ `--check`。revert が B の前の版と sitemap をバイト単位で戻し、どちらも戻したカタログに依存しません。0 以外なら別の何かがずれています。調べる。むやみに再実行しない。
6. 旧のリリース関門を手元で、旧 `pages-release.yml` と**同じ順・同じコマンド**で通す（`ruff`、`--extra unarxive`、「skip なし」の検査を含む。revert 後の `.github/workflows/pages-release.yml`（= `<mergeB>^1` の版）の 93–107 行）。失敗で自分のシェルが `exit 1` で落ちないよう、保存したスクリプトにせず 1 つずつ打つ。

   ```
   uv sync --frozen --extra dev --extra unarxive
   ```

   ```
   uv run --frozen --extra dev ruff check paperpilot/
   ```

   ```
   uv run --frozen --extra dev --extra unarxive pytest paperpilot/tests -q -rs 2>&1 | tee pytest-result.txt
   ```

   - `pytest-result.txt` の要約行を目で読む。`0 failed` で、`skipped`/`SKIPPED` の行がないこと。CI の検査は次で、何も見つからないことが条件です。

     ```
     grep -Eq '(^| )[0-9]+ skipped(,| in|$)|^SKIPPED ' pytest-result.txt
     ```

   - （要確認）`--extra unarxive` で既知の skip が 1 つ（duckdb）消えます。もう 1 つ、Linux 専用のテスト（`test_slide_pdf_isolation.py::test_isolated_visibility_gate_has_exact_parity_with_core`、`skipif(not sys.platform.startswith("linux"))`）は Linux 以外の手元で skip になります。報告された skip がそれ**だけ**かを確かめてから、手元の「0 failed」を CI と同等とみなす。最終的には Linux（または Docker の runner）で本物の関門を通す。

   ```
   bash .github/scripts/validate-pages-release.sh local "$(git rev-parse HEAD)" docs
   ```

   - sha を書き込まず `"$(git rev-parse HEAD)"` を使います。下のデータだけの commit の後は HEAD が動き、古い sha だと `validate-pages-release.sh` が `checkout SHA … != …` で拒否するためです。
   - この 3 つを**2 回**通す。1 回目はデータだけの commit の前（HEAD は 4c の finish-revert の commit）。2 回目はその commit の直後（HEAD はその新しい commit）。両方通ってから push する。
   - `viewer/test_search_viewer.py::test_search_frozen_evaluation` が失敗したら: 戻したカタログが `docs/search-index-v2.json` の元を変えた場合は想定どおりです（promote と同じ、frozen fixture と正当な更新の問題。A1、R9）。この fixture の生成スクリプトはありません。`paperpilot/tests/viewer/evaluate_search_frozen.mjs` が見ている内容に合わせて、`paperpilot/tests/fixtures/search-v2/frozen-eval-v1.json` の `frozen_corpus` の 3 項目を、作り直した `docs/search-index-v2.json` に合わせて手で直す。
     - `index_sha256`: `shasum -a 256 docs/search-index-v2.json`（Linux では `sha256sum`）
     - `index_bytes`: `wc -c < docs/search-index-v2.json`
     - `row_count`: `jq 'length' docs/search-index-v2.json`
     - そのあと関門を再実行する。`queries` は触らない（index ファイルから決まるのは `frozen_corpus` だけ）。

**1–6 の結果を、6 の frozen fixture の修正も含めて**、revert とは別の**データだけの commit 1 つ**にします（fixture の修正を抜くと、push 後に `pages.yml` の frozen eval で落ちる）。commit 後の 2 回目の関門が通って初めて、次の手順 5 で旧サイトが「B の前の tree + `<mergeB>` の後の全変更」と一致します。

5. ☐ push する。`docs/**` が変わると、戻った Python の `pages.yml` が動き、旧サイトを GitHub Pages に出し直します。手順 10 を実行済みなら、転送ページは上書きされます。
   - 戻った旧 workflow（`theme-on-demand.yml` など）は、切替の手順 7 で enable したままです。旧の流れで動いてよいかを確かめてから `accepting=true` に戻す（要確認）。
6. ☐ 許可リストから `https://paperpilot.pages.dev` を外す。
7. apps/api の Worker はそのまま残す。revert でルートの `wrangler.jsonc` と `worker/` が戻りますが、Workers Builds の root directory は `apps/api` のままなので、出し直されるのは apps/api です。Durable Object のカウンタは何もしなくてよい。☐ Cloudflare Pages のプロジェクトは使わずに置くか、本番デプロイを消す。

### ↩ Worker（`<mergeB>` の後）

`<mergeB>` の後の develop には `worker/` も `wrangler.legacy-rollback.jsonc` もありません。

1. ☐ すぐに `accepting=false` にする（60 秒以上待つ）。✔ `/api/health` が `accepting:false` を返す。
2. 原則は「apps/api を直して前に進める」。修正を develop に入れれば、Workers Builds が apps/api を出し直す。
3. 急ぐときは apps/api の以前の版に戻す。戻せるのは Durable Object の最後の migration の後に出した版だけ（Cloudflare の制約: 間に DO のクラスの追加・削除があると rollback できない）。#742 で migration v2（Pacer DO）を足したので、その版より前には `wrangler rollback` で戻れない。Pacer を外すときも revert で `Pacer` のクラスと v2 を消さず、`PACER_ENABLED` を外すだけにする（クラスを消すには migration v3 の `deleted_classes` が要る）。

   ```
   pnpm --filter @paperpilot/api exec wrangler rollback <version-id>
   ```

   **注意（#1108）**: Cron の時刻は版ではなく Worker に付くので、`wrangler rollback` では戻らない。#1108 の Cron の守り（`src/watchdog/cron.ts`）より前の版には戻さない。5 分ごとの Cron が登録されていると、毎日の仕事が 5 分ごとに動く。それより前に戻したいときは revert の PR で前に進める。

4. 旧 Worker（`origin/feat/ts-migration` の `worker/`）は、**そのままでは代わりになりません**（2026-10-08 にコードで確認）。
   - CORS の許可は `https://taichiiiiiiii.github.io` だけで、コードに直書き（`worker/response.js` の `PAGES_ORIGIN`）。KV の `origin_allowlist` も読まない。新サイトのフォームは preflight で失敗する。
   - 重複確認で `develop/docs/themes/themes-manifest.json` を読む（`worker/themes-post.js`）。データ移動の後はこのファイルが無く 404 になり、すべての依頼が 503 になる。
   - KV の `accepting` を読まず、`/api/health` も無い。止めるには再デプロイするか、secret `GH_DISPATCH_PAT` を消すしかない。
   - dispatch の入力（`theme`、`request_id`）と `ref` は新しい `theme-on-demand.yml` と合っている。応答の形も新しいフォームが読める。KV のキーは apps/api とぶつからない。

   **決定（2026-10-08、ユーザー「推奨で進めて」）: 旧 Worker の予備は用意しない。** 切替後の戻し方は、受付停止（`accepting=false`）、apps/api の以前の版への `wrangler rollback`、修正版を develop に入れて出し直す、の 3 つ。apps/api は切替の前に Phase W で本番に出して確かめてある。旧 Worker が要るほどの事態になったら、上の 3 点を直してから出す（その場合も手順 5 で先にビルドを止める）。
5. 旧 Worker を出し直す場合は、**先に** Workers Builds を止める。止めないと、次の develop への push で apps/api に上書きされる。
   - ☐ いまのビルド設定（リポジトリ、production branch、root directory `apps/api`、build・deploy command、build watch paths、build variables の `NODE_VERSION` など）をすべて控える。
   - ☐ Dashboard → Workers & Pages → `paperpilot-themes` → Settings → Builds → **Disconnect**。切断中は push してもビルドもデプロイも起きない。
   - そのあと、用意した旧 Worker を `wrangler deploy -c wrangler.legacy-rollback.jsonc` で出す（DO の stub クラスと migration v1 を保つため、`wrangler rollback` ではなく `deploy`）。
   - ↩ 元に戻すときは Settings → Builds → **Connect** でつなぎ直し、控えた設定を入れ直す（切断で設定が残るかは公式に書かれていないので、入れ直す前提）。つないだ後の最初の develop への push か手動ビルドで、apps/api が出し直される。
   - 使わないもの: deploy command を `npx wrangler versions upload` に変える方法（DO の migration を含む版はアップロードできず失敗しうる）、Branch control の変更や Build watch paths（完全には止まらない）。
   - 出典: https://developers.cloudflare.com/workers/ci-cd/builds/#disconnecting-builds 、https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/

---

## revert で戻らないもの

次のものは revert では戻りません。

| 戻らないもの | 戻し方の場所 |
|---|---|
| Workers Builds の設定（root directory、`NODE_VERSION`、preview builds、Disconnect） | ↩ W 手順 4、↩ Worker（`<mergeB>` の後）手順 5 |
| KV の値 | 6.1 の表、R-B 手順 1・6 |
| DO の保存内容 | R-B 手順 7（何もしない） |
| Worker の版（`wrangler rollback` と旧 Worker の出し直し） | ↩ W、↩ Worker（`<mergeB>` の後） |
| Cloudflare Pages のデプロイ | P2 の ↩、R-B 手順 7、観察の `pages-rollback.yml` |
| GitHub Deployment の記録 | §6.2 に個別の手順なし（要確認） |
| GitHub Pages の中身（転送ページ） | R-B 手順 5（旧 `pages.yml` が上書き） |
| workflow の有効・無効 | 切替 手順 2・7 |

---

## 運用: 秘密と期限

| 秘密 | 置き場所 | 期限 | 更新のしかた |
|---|---|---|---|
| `GH_DISPATCH_PAT`（fine-grained、対象 `automatic-paper-search` のみ、Actions: Read and write） | Worker `paperpilot-themes` の secret | 2026-12-26 に作り直し、2027-03-26（JST、`github-authentication-token-expiration: 2027-03-25 15:00 UTC`）失効（前は 2027-01-07）。Worker の見張り（R1-6）が GitHub の応答ヘッダ `github-authentication-token-expiration` で毎日確かめ、残り 14 日未満と 3 日未満で `watchdog` issue に知らせる（2026-12-25 に #941） | 新しい PAT を作り、`apps/api` で `pnpm exec wrangler secret put GH_DISPATCH_PAT`。`/api/health` の `pat_configured` が `true` を確認。古い PAT は GitHub で失効させる |
| `CLOUDFLARE_API_TOKEN`（Account: Cloudflare Pages Edit、このアカウントのみ） | GitHub environment `cloudflare-pages-deploy` | 期限なし | Cloudflare で作り直し、`gh secret set CLOUDFLARE_API_TOKEN --env cloudflare-pages-deploy`。次の `pages` の deploy が緑を確認 |
| `CLOUDFLARE_PIPELINE_DEPLOY_TOKEN`（Account: Containers Edit・Workers Scripts Edit、このアカウントのみ。#819） | GitHub environment `cloudflare-pipeline-deploy` | 2026-12-23（JST）登録、90 日。失効は 2027-03-22 ごろ（作成日起点の推定。正確な日付は Cloudflare のトークン一覧で確認）。Worker の見張りはこのトークンの期限を知らせない（確かめるのは `GH_DISPATCH_PAT` だけ） | Cloudflare で作り直し、`gh secret set CLOUDFLARE_PIPELINE_DEPLOY_TOKEN --env cloudflare-pipeline-deploy`。次の `pipeline-deploy` の run が緑を確認 |
| `CLOUDFLARE_ACCOUNT_ID` | 同上 | なし | 変わらない |
| `PAPERPILOT_GROQ_API_KEY` | リポジトリの secret | 提供元の設定による。系譜は 2026-10-11 から LLM なしが既定（R2-24）なので、学会・深掘りの系譜でだけ使う | `gh secret set` |
| `PAPERPILOT_OPENALEX_API_KEY`（無料キー、1 日 $1 分＝キーなしの 10 倍、2026-12-16 からアカウントごとの固定時刻に補充。`X-RateLimit-Reset` で残り秒数を確認） | リポジトリの secret（2026-10-11 登録） | 期限なし（openalex.org の Settings → API key。「Rotate」で作り直すと旧キーは無効） | openalex.org で Copy → `pbpaste` で受けて `printf %s "$T" \| gh secret set PAPERPILOT_OPENALEX_API_KEY`。応答ヘッダの `x-ratelimit-limit-usd: 1` で効いていることを確かめる |
| `PAPERPILOT_S2_API_KEY`（Semantic Scholar） | リポジトリの secret（2026-11-23 登録） | 期限の明示なし。約 60 日使われないと提供元が自動で削除する（[s2-folks の API_RELEASE_NOTES.md](https://github.com/allenai/s2-folks/blob/main/API_RELEASE_NOTES.md)、2024 年 10・11 月の Breaking change）。使う workflow（`collect-weekly`・`conference-lineage-regen`・`regen-themes`・`theme-on-demand`）がすべて 60 日止まると失効し得る | 再申請 → `gh secret set PAPERPILOT_S2_API_KEY`。次の run の系譜を作る step（`theme-on-demand`・`regen-themes`・`conference-lineage-regen`、`collect-weekly` の「Regenerate eligible conference lineages」）の `s2 citations summary: … key=yes` ログで効いていることを確かめる |
| 段階 2 の Worker `paperpilot-pipeline` の secret（#816。Worker は deploy 済み。2026-12-26 に `wrangler secret list` で名前を確認。deploy と `EGRESS_S2_API_KEY`・`EGRESS_OPENALEX_API_KEY`・`PACER_TOKEN`・`PIPELINE_TOKEN`・`EGRESS_PACER_ORIGIN` の登録は `pipeline-deploy.yml`、#819。手順は「運用: 段階 2 の pipeline Worker」）: **登録済み** = `EGRESS_S2_API_KEY`・`EGRESS_OPENALEX_API_KEY`・`PACER_TOKEN`（`paperpilot-themes` と同じ値）・`PIPELINE_TOKEN`・`EGRESS_PACER_ORIGIN`（鍵ではなく URL）。**未登録（任意）** = `EGRESS_GROQ_API_KEY`・`EGRESS_GITHUB_TOKEN`。**フラグ** `PIPELINE_ENABLED`・`EGRESS_PACER_ENABLED` も secret に置く。費用の許しの `COST_PERMIT`（#1194、未登録 = 切。「費用の許し」）も同じ。確認の時点ではどちらも無い（端点は 404）。`PIPELINE_ENABLED` は使うあいだだけ入れる（#851） | Worker `paperpilot-pipeline` | 元の鍵と同じ | `cd apps/api && pnpm exec wrangler secret put <名前> -c wrangler.pipeline.jsonc`。止めるときは `wrangler secret delete PIPELINE_ENABLED -c wrangler.pipeline.jsonc`（端点が 404 になる）。動いている Container は `POST /api/pipeline/stop` か 90 分の上限で止まる。**`EGRESS_PACER_ENABLED` は動いている Container の run が 0 本のときだけ入れる・外す**（`/api/pipeline/status` を両方の slot で `running: false` と確かめてから。env は start のときに決まる）。本番の Pacer の kill switch（`PACER_ENABLED` を消す）を入れると、`EGRESS_PACER_ENABLED=1` の Container の S2・arXiv の要求は 428 で送られない（fail closed）ので、その run は `stop` で止める。design 56 §4.1 の PR4・§5.5・§5.6 |
| 段階 3 の GitHub App `paperpilot-publisher-taichiiiiiiii`（#951。権限は `contents: write`・`metadata: read` だけ、インストールはこのリポジトリだけ）: **秘密鍵** `GITHUB_APP_PRIVATE_KEY`（Worker の secret だけ。GitHub の secret・R2・var・ログには置かない）、**数字** `GITHUB_APP_ID`・`GITHUB_APP_INSTALLATION_ID`（秘密ではない）。**登録済み**（2026-12-26。`wrangler secret list --name paperpilot-themes` で名前を確認。値は見ない）。コードは `PUBLISHER_ENABLED` がちょうど `1` のときだけ読む（`apps/api/src/publisher/app-config.ts`） | Worker `paperpilot-themes` | 鍵に期限は無い（GitHub の App の設定で作り直すか消すまで有効）。仕事ごとの installation token は 1 時間で切れ、仕事の終わりに取り消す | **登録（オーナーの手元で、鍵は表示しない）**: GitHub の鍵は PKCS#1（PEM のラベル `RSA PRIVATE KEY`）。Worker の WebCrypto は PKCS#8 しか読まず、コードも env では PKCS#8 だけを受けるので、登録のときに 1 回だけ変換して標準入力で渡す: `cd apps/api && openssl pkcs8 -topk8 -nocrypt -in <鍵のファイル> \| pnpm exec wrangler secret put GITHUB_APP_PRIVATE_KEY`（変換した鍵をファイルに残さない）。数字の 2 つは #961 から `wrangler.jsonc` の `vars`（`GITHUB_APP_ID` = 6393265、`GITHUB_APP_INSTALLATION_ID` = 197390234）にあり、登録は要らない（ダッシュボードの変数は Workers Builds の次の deploy で消えるので使わない）。確かめ: `wrangler secret list` に名前が出ること（値は出ない）。**作り直し**: App の設定で新しい鍵を作る → 上と同じに `secret put` → 古い鍵を App の設定で消す。**止める**: `wrangler secret delete GITHUB_APP_PRIVATE_KEY`（以後どの仕事も token を作れない）か、App のインストールを外す |
| 段階 3 の取り込みトークン（#964、D-56-16）: Worker の secret `PUBLISHER_INGEST_TOKEN`（入れ替えの間だけ旧い値を `PUBLISHER_INGEST_TOKEN_PREVIOUS`）と、同じ値の GitHub の secret `PAPERPILOT_INGEST_TOKEN`（`ingest-shadow` の job の投稿の step の env だけ）。`PUBLISHER_TOKEN` と同じ値にしない。**登録済み**（2026-12-26。Worker の `PUBLISHER_INGEST_TOKEN` と GitHub の `PAPERPILOT_INGEST_TOKEN`。`PUBLISHER_INGEST_TOKEN_PREVIOUS` は入れ替えの間だけなので今は無い） | Worker `paperpilot-themes`＋リポジトリの secret | 90 日ごとに入れ替える（期限の仕組みは無い。手で入れ替える） | 「運用: 段階 3 の取り込みの影（#964）」の手順（作成・入れ替え・止め方） |
| 段階 3 の `PUBLISHER_TOKEN`（`/api/publisher/*`・`/api/publisher-jobs/*` のオペレーターの bearer。`PUBLISHER_INGEST_TOKEN` と同じ値にしない）: **登録済み**（2026-12-26） | Worker `paperpilot-themes` | 期限の仕組みは無い（漏れた疑いがあれば入れ替える） | 「運用: 段階 3 の theme-build の影（#961）」の前提 5 と同じに作って `wrangler secret put PUBLISHER_TOKEN`。値は chmod 600 のファイルにだけ置く |
| 段階 3 のスイッチ: Worker の `PUBLISHER_ENABLED`（ちょうど `1` で有効）とリポジトリの変数 `PAPERPILOT_INGEST_SHADOW`（ちょうど `on` で `ingest-shadow` の job が動く）。**どちらも設定済みで動いている**（2026-12-26: `PUBLISHER_ENABLED=1` を 10:25:46Z に、`PAPERPILOT_INGEST_SHADOW=on` を 10:43:57Z に。Publisher の route は Bearer で守られて応答し、`ingest-shadow` の job は動く。訓練の結果は「運用: 段階 3 の theme-build の影」の記録） | Worker `paperpilot-themes`（secret）＋リポジトリの変数 | なし（スイッチ） | **止め方**: Publisher を止めるなら `cd apps/api && yes \| pnpm exec wrangler secret delete PUBLISHER_ENABLED`（`/api/publisher*` が 404。DO の 5 分ごとの alarm は止まらない）。取り込みの影だけ止めるなら `gh variable delete PAPERPILOT_INGEST_SHADOW -R taichiiiiiiii/automatic-paper-search`（次の run から job は skip）。どちらも公開には影響しない。入れ直す手順は「運用: 段階 3 の取り込みの影（#964）」 |

- 片付け（2026-12-26）: 本番 Worker `paperpilot-themes` から `EGRESS_S2_API_KEY`・`EGRESS_OPENALEX_API_KEY` を外した（Container の鍵は `paperpilot-pipeline` にだけ置く）。段階 0 の使い捨て Worker `paperpilot-s2-probe` を削除した（`wrangler secret list --name paperpilot-s2-probe` が `not found`）。
- 失効すると: PAT はテーマ依頼の受付が `401`（Worker は 502 を返す）。Cloudflare のトークンは `pages` の deploy が失敗する（公開中のサイトはそのまま）。
- 見張り: Hermes の cron「PaperPilot 本番の見張り」（`~/.hermes/scripts/paperpilot_watchdog.sh`）が観察期間中は毎朝、`/api/health`・主要ページ・旧サイトの転送・`pages`/`tests`/`data-audit`/`theme-on-demand` の最新の結果を確かめ、問題があるときだけ知らせる。
- 見張り（R1-6、デプロイ済みで稼働中）: 同じ確認を Worker `paperpilot-themes` の Cron Trigger に移した（次の節）。デプロイ後 1〜2 週間は Hermes の見張りと並べて動かす。

## 運用: Worker の見張り（Cron Trigger、R1-6）

設計と確かめる内容は design 50 §9。Worker の `scheduled`（`apps/api/src/watchdog/`）が毎日 00:30 UTC に動き、問題の集まりが変わったときだけ `.github/workflows/alert.yml` を dispatch して、ラベル `watchdog` の issue 1 つに書く（GitHub のメールで届く）。月曜は `conference-watch.yml`（R3 の新しい回の検知）も dispatch する。新しい秘密は要らない（既存の `GH_DISPATCH_PAT` と `GITHUB_TOKEN`）。

### デプロイ（☐ 承認。merge の後の develop で）

1. ☐ Cloudflare アカウントの Cron Trigger の数を確かめる（Free は**アカウントで 5 個**、他プロジェクトと共有）。ダッシュボードの Workers の各 Worker の「Settings → Triggers」、または他の Worker の `wrangler.*` の `triggers.crons` を数える。この Worker は 2 個使う（`apps/api/wrangler.jsonc` の `"triggers": {"crons": ["30 0 * * *", "*/5 * * * *"]}`。`test/wrangler-config.test.ts` で固定。2 本目は #1108 の見回り）。
2. ☐ `alert.yml` と `conference-watch.yml` が develop にあることを確かめる（dispatch は `ref: develop` で、無いと 404 で失敗する）。
3. オフライン確認: `cd apps/api && pnpm exec wrangler deploy --dry-run --outdir /tmp/pp-api-dry`（デプロイしない。bindings の表示に KV と DO が出る）。
4. ☐ デプロイ: `cd apps/api && pnpm exec wrangler deploy`（Workers Builds 経由でも同じ設定が入る）。出力の末尾に `schedule: 30 0 * * *` と `schedule: */5 * * * *` が出ることを確かめる。DO の migration（`v1`）は変えていない。
5. 動作の確認（どちらか）:
   - 次の 00:30 UTC を待ち、`pnpm exec wrangler tail paperpilot-themes` か Workers Logs で `watchdog: N problem(s); decision=…` の行を見る。
   - すぐ確かめたいとき: ダッシュボードの Worker →「Settings → Triggers → Cron Triggers」の実行履歴、または `wrangler dev --test-scheduled` をローカルで起動して `curl "http://localhost:8787/__scheduled?cron=30+0+*+*+*"`（ローカルは `DISPATCH_MODE` が live でも、KV はローカルの空の KV になるので `accepting` の問題が出る。dispatch させたくないときは `--var DISPATCH_MODE:dry-run` を付ける）。
6. 通知の経路だけ確かめる: `gh workflow run alert.yml --ref develop -f status=problem -f summary='テスト通知（R1-6 の導入確認）'` → issue が 1 つでき、メールが届くこと。続けて `-f status=resolved -f summary='テスト終了'` で閉じる。
7. 1〜2 週間 Hermes の見張りと並べ、通知の差が無ければ Hermes の cron を止める（スクリプトは残す）。

### 運用

- 状態: KV `CONFIG_KV` のキー `watchdog_state`（JSON）。`wrangler kv key get --binding CONFIG_KV watchdog_state --remote`（`apps/api` で）。消すと次の実行で「新しい問題」として通知し直し、テーマ数の基準も今の件数から取り直す。
- 同じ問題は繰り返し通知しない（7 日ごとに再通知）。workflow の失敗は run ごとに新しい通知になる。テーマ数の減少は 1 回だけ知らせ、次の日から新しい件数を基準にする。
- 本番の遅れ（#925）: 本番の配備の記録（environment `cloudflare-pages-production`、`gh-record` が書く）の最新の成功の版が、develop に 60 分より前に入った「配るファイル」の変更（`pages-release.yml` の `ADMIT_PATHS` と同じ。テストで一致を固定）を含まないと `prod-lag:<本番の版>` で知らせる。stale で飛ばした release の代わりの release が失敗したまま、などの隙間を拾う。公開は成功したが記録の手順が失敗した場合も同じ知らせになる（full-validation と gh-record を確かめる）。最新の記録がロールバック（`release_kind: rollback`）なら意図して古い版に留まっているので、記録から 24 時間は知らせない。その後は、ロールバックより後に develop に入った配るファイルの変更があれば【低優先】で知らせる（通常の release で元に戻る）。記録・履歴・差分を読めない（検査が例外で止まった場合を含む）状態が 2 回の見張りで続いたら【低優先】の「確かめられなかった」を 1 つ（1 回だけなら何も知らせず、開いている遅れの知らせは閉じない。同じキーで重ねない。PAT が拒まれたときは PAT の問題だけ）。見張りの cron は毎日 00:30 UTC なので、気づくまで最大約 24 時間かかる（読み取り失敗の知らせはさらに 1 日）。GitHub の呼び出しは 1 回の見張りで最大 6 回（配備の一覧 1・状態 3 まで・develop の commit 1 ページ・compare 1）。公開の基準は変えない。
  - 確かめられない状態が続く間も、開いている遅れの知らせ（`prod-lag:*`）は残し、「確かめられなかった」と並べる。
  - 意図した動き（#932）: ロールバックの知らせは通常の問題と同じ扱いで、通常の release が出るまで Issue は開いたままになり、7 日ごとに再通知する。cron が 1 日 1 回なので、24 時間の抑止は実質 24〜48 時間。ロールバックの時点より前に develop に入った変更は、戻した原因でなくても知らせない（受け入れている）。ロールバックが長く続き、commit の一覧 1 ページ（100 件。merge した枝の commit も数える）でロールバックの時点まで届かないと、見える範囲に配るファイルの変更が無ければ、2 回の見張りの後に「確かめられなかった」になることがある。
- 止めたいとき: `wrangler.jsonc` の `triggers.crons` から `30 0 * * *` を外してデプロイ（`*/5 * * * *` は依頼の見回りなので残す）。急ぎなら GitHub で `alert.yml` を Disable workflow にする（Worker の dispatch は失敗し、Workers Logs に残るだけ）。
- PAT が失効すると通知も止まる（dispatch が 401）。そのため失効日を 14 日前・3 日前に知らせる。失効後は Hermes の見張り（並行期間中）か、Workers Logs の `alert dispatch failed: 401` でしか分からない。
- 新しい回の issue（ラベル `conference-watch`）: 新しい pending-edition が出たときだけ書く。自動では公開しない。承認は issue に書いたコマンド（arXiv 経由の `conference-on-demand.yml`）か、公式 proceedings のアダプタ（design 52 §8.3）で一覧を作る。

## 運用: 新しいテーマの受付をわざと止める・再開する（#1204、設計 58 §2）

受付を止めるのは KV `accepting` だけ。`planned_pause` は「わざと止めた」と見張りに教える印で、これ自体は何も止めない・開けない。

| `accepting` | 印 | 毎日の見張り（09:30 JST） |
|---|---|---|
| `"true"` でない | 正しい形 | 異常にしない。Issue も開かない。ほかの問題で知らせが出る時だけ「状態」として 1 行添える |
| `"true"` でない | 無い・読めない・形が違う・日時が先 | 今までどおり「受付が止まっている」と知らせる |
| `"true"` | 残っている | 異常にしない。「印が残っている」と 1 回だけ書く（開いている見張りの Issue へのコメントと Workers Logs。Issue が無ければ Logs だけ） |

印の形は次のとおり。欄が 1 つでも多い・足りないと、印が無いのと同じ扱いになる。

- `v`: 数の `1`
- `reason`: 1 行、1〜200 文字。Workers Logs にだけ出る（Issue・`/api/health`・サイトには出ない）。秘密や個人の情報は書かない
- `since`: 止めた時刻。UTC で `2027-01-02T08:16:00Z` の形だけ（日本時間から 9 時間引く）。今より先の時刻は使えない

どれもリポジトリの一番上で流す。☐ はオーナーの承認が要る操作。

**止める（☐）**

1. 印を先に書く（逆の順だと、間に見張りが動いた時に異常と出る）。`reason` は状況に合わせて変える。

```bash
SINCE=$(date -u +%Y-%m-%dT%H:%M:%SZ)
pnpm --filter @paperpilot/api exec wrangler kv key put --namespace-id=3e11d3e73dae42a8b94f06a9fa9de19f planned_pause '{"v":1,"reason":"account feature in preparation (#1188)","since":"'"$SINCE"'"}' --remote
```

2. 受付を止める。

```bash
pnpm --filter @paperpilot/api exec wrangler kv key put --namespace-id=3e11d3e73dae42a8b94f06a9fa9de19f accepting false --remote
```

3. 印を読み戻し、書いたとおりか見る。60 秒以上待って `/api/health` が `accepting:false`（印はここには出ない）。

```bash
pnpm --filter @paperpilot/api exec wrangler kv key get --namespace-id=3e11d3e73dae42a8b94f06a9fa9de19f planned_pause --remote --text
```

4. 次の 00:30 UTC の後、Workers Logs に `state, not a problem` の行があり、`health:accepting` が無い。

**もう止まっている時に印だけ書く**（2027-01-02 17:16 JST の停止の分。#1204 の配備の後に 1 回）

```bash
pnpm --filter @paperpilot/api exec wrangler kv key put --namespace-id=3e11d3e73dae42a8b94f06a9fa9de19f planned_pause '{"v":1,"reason":"account feature in preparation (#1188)","since":"2027-01-02T08:16:00Z"}' --remote
```

**再開する（☐。今はしない）**

今の受付を `true` に戻すと、依頼したテーマはまた**全員に公開**される。アカウントができた後の再開は、`accepting` ではなく、ログインした人の**非公開の依頼だけ**を別のスイッチで開く（設計 58 §2・§11）。その時も `accepting` は `false`、印も残したままにする。

公開の依頼を受ける形にもう一度戻すとオーナーが決めた時だけ、次の順で流す（受付を先に開け、印は後で消す）。

```bash
pnpm --filter @paperpilot/api exec wrangler kv key put --namespace-id=3e11d3e73dae42a8b94f06a9fa9de19f accepting true --remote
pnpm --filter @paperpilot/api exec wrangler kv key delete --namespace-id=3e11d3e73dae42a8b94f06a9fa9de19f planned_pause --remote
```

**注意**

- **わざと止めている間は、この手順書のほかの節の「`accepting=true` に戻す」を流さない。** 確かめの「`accepting: true`」は `false` と読み替える。
- 印を消し忘れると、次に思わず止まった時も知らせが出ない。再開したら必ず消す。
- 作業のための短い停止には印を書かない。長引いた時に見張りが知らせるため。
- サイトは `/api/health` の `accepting` だけを見るので、印が無くても、止まっていれば「受付は、いま止めています」の文を出す。

## 運用: リリース後のブラウザ検査（prod-e2e.yml）

- `pages` / `pages-rollback` / `regen-themes` / `theme-feeds` / `theme-on-demand` / `conference-on-demand` / `collect-weekly` が develop で成功するたびに、`.github/workflows/prod-e2e.yml` が本番（`PUBLIC_ORIGIN`）に Playwright の `@prod`（読み取りだけ。Chromium のデスクトップ 1280px とモバイル 375px）を流す。毎週月曜 03:40 UTC は `@prod-crawl`（同じオリジンのリンクを深さ 2・最大 300 ページ、外部リンクは少数を HEAD）だけを流す。
- 失敗すると `alert.yml` を `channel=prod-e2e` で dispatch し、ラベル `prod-e2e` の issue 1 つに書く（Worker の `watchdog` issue とは別）。次に通ったときに `resolved` で閉じる。自動のロールバックやリリースの停止はしない。レポートは artifact `prod-e2e-report`（14 日）。戻すかどうかは人が決め、戻すなら**まず git**（develop で revert し、いつもの `pages.yml` で出し直す。「運用: 本番を戻す」）。`pages-rollback.yml` は本番で未確認の予備で、動かすと先に、列で待っている `pages-release`（theme-on-demand と始まったものを除く）を取り消してから戻す（#791、`cancel_pending` のジョブ。取り消した run は job の要約と注記に出る。promote の commit は develop に残り、次の配備に入る。watchdog はこの取り消しを失敗として知らせない）。**戻るのは次の release まで**なので、手順は「予備: Pages のロールバック」を見る。
- 手元から: `E2E_BASE_URL=https://paperpilot.pages.dev pnpm --filter @paperpilot/web e2e:prod`（ビルド不要）。リモートで動かすときはテーマ依頼の Worker への GET 以外の要求を止めるので、本番に依頼が送られることはない。
- GITHUB_TOKEN で起動された run（`theme-on-demand` の upgrade ジョブが起こす拡張版、`regen-retry` が起こす `regen-themes`）は、完了しても workflow_run を起こさない。そのため `theme-on-demand.yml`・`regen-themes.yml` の `prod-e2e` ジョブが、bot が起動した run で release が成功したときだけ `prod-e2e.yml` を dispatch する（失敗しても公開の run は失敗にしない。#508）。
- workflow_run は既定のブランチ（develop）にある workflow ファイルでしか動かない。merge するまでは `gh workflow run prod-e2e.yml --ref <branch>` でも smoke は develop 以外では `if:` で止まる。

## 運用: 本番を戻す（git が先。`pages-rollback.yml` は予備、#791・#1082）

**戻すときは git を先に使う（オーナーの決定、2026-12-28、#1082）。** develop で悪い変更を revert する PR（テーマなら取り下げの PR）を merge し、いつもの `pages.yml` が出し直すのを待つ。develop と本番がずれないので、後の自動の公開で元に戻ることが無い。テーマを外す手順は「最初の本番の公開」の手順 8、時間の見込みもそこにある。

`pages-rollback.yml` は、git の道が使えないときの**予備**。前の版を断る問題は直した（#1078）が、**本番で動かしたことは一度も無い**（実行 0 回、2026-12-28）。確かめる練習（練習 B）は行わないと決めたので、使うなら初めての実行になる。以下はその予備の説明。

### 予備: Pages のロールバック（`pages-rollback.yml`）

実行するのは `pages-rollback.yml` です。本番を切り替えるジョブ（`rollback` → `smoke` → `record`）は呼び出し専用の `pages-rollback-apply.yml` にあり、`paperpilot-pages-production` の列を 1 件として持ちます（`pages-release.yml` と順番に動く）。このファイルを直接実行することはできません。

**ロールバックが効くのは次の release までです。** 取り消しで枠が空いて動き出す `pages` の run でも、後から来るどの release でも、成功すれば develop の今の内容が本番に出直ります（残した theme-on-demand の release も同じ）。

**本当に戻したら、まず develop を直すか、公開を止める（Issue #1079 が片付くまでの決まり）。** 何もしないと、次の自動の公開が、知らせなしに最新の版へ戻します。公開を止めるとは、develop に merge せず、訪問者の依頼を KV `accepting=false`（6.1）で止めることです。毎日 09:30 JST の自動の仕事はこれでは止まらないので、それまでに develop を直します。

1. **先に develop を直すか止める。** 悪い変更を revert するか、直せるまで merge と、データを push する workflow の実行を止めて（凍結）から、ロールバックする。
2. ロールバックする: `gh workflow run pages-rollback.yml --ref develop -f target_sha=<記録済みの成功したデプロイの sha> -f confirm=ROLLBACK`
   - 今より前の版も選べるように直しました（#1078）。ただし**本番で動くかは確かめていません**。選び方と確かめ方は下の「予備を使う手順」の 1・2。
3. **develop が直ったら `pages.yml` を手で実行する**: `gh workflow run pages.yml --ref develop`。取り消した release のデータは、誰かが release を動かすまで公開されません。bot が `GITHUB_TOKEN` で行う push では `pages` の run が起きないので、待っていても出ません。revert の push で起きた `pages` の run も、待ちのままならロールバックが取り消します。

### 取り消しの試し（読むだけ）

`ROLLBACK_CANCEL_DRY_RUN=1` を付けると、`rollbackCancelCli.ts` は run と job を GET で読み、各 run を `would cancel` / `keep`（理由つき）で表示するだけで、何も取り消しません。予備を使う前に、手元の develop の checkout で使います。

```bash
GITHUB_TOKEN="$(gh auth token)" GITHUB_REPOSITORY=taichiiiiiiii/automatic-paper-search \
  ROLLBACK_CANCEL_DRY_RUN=1 pnpm exec tsx apps/pipeline/src/release/github/rollbackCancelCli.ts
```

変数を付け忘れると本当に取り消すので、1 行目から 2 行目まで丸ごと実行します。

### 予備を使ったときの確認表（☐ 承認。本番が実際に戻る）

- ☐ 事前: develop を凍結し、戻し先の sha を控え、上の試しを流す。
- ☐ 順番: `validate_target` → `cancel_pending` と `apply` が並列（`apply` の中は `rollback` → `smoke` → `record`）。
- ☐ 待ちだった呼ぶ側の run が取り消され、id が `cancel_pending` の notice（`pages-rollback-cancelled run_ids=…`）と要約に出る。
- ☐ もう始まっていた release は取り消されず、最後まで動く（ロールバックはその後に動く）。
- ☐ theme-on-demand の run は残っている（ロールバックの後に動くと develop の内容が出直ることも確かめる）。
- ☐ `cancel_pending` が失敗した場合は要約にその旨が出る。ロールバックは続くので、待ちの release を手で確かめる。
- ☐ watchdog: 取り消しの記録（notice）がある `pages` / `regen-themes` / `theme-feeds` の `cancelled` は知らせない。記録の無い `cancelled` は知らせる。
- ☐ 後始末: 凍結を解き、`pages.yml` を実行して、本番が develop の内容に戻ったことを確かめる。取り消した run のデータが含まれることも確かめる。

### 予備を使う手順: 前の版へ戻し、最新へ帰る（#1077。☐ オーナーの承認。本番が実際に切り替わる）

**練習としては行わない（オーナーの決定、2026-12-28、#1082）。公開の前提でもない。** もとは「練習 B」として書いた手順で、git の道が使えず予備を使うときのために残す。守りはそのまま守る。上の確認表のうち、待ちの run の取り消しと theme-on-demand の項目は、列を空にしてから流すこの手順では起きない。悪い版から戻すときは、**手順 7 の前に develop を直す**（直さずに帰ると、悪い版がまた出る）。

**読み手に見えるもの**: 戻してから最新へ帰るまでの間、前の版のサイトが出る。手順 2 で差が無い版を選ぶので、中身は同じに見える。止まる時間は無い見込み（Cloudflare が配る版を切り替えるだけ）。帰りの `pages.yml` は約 8 分（2026-12-28 の実測 8 分 14 秒）。

**0. 前提**

- #1077 を直した PR #1078 が merge 済みで、その merge で起きた `pages` の run が成功している（`pages*.yml` を変える merge は本番の release を起こす）。
- 09:30 JST（00:30 UTC）の Cron の前後と月曜の朝を避ける。終わるまで develop に merge しない。
- 訪問者の依頼は止めなくてよい。途中で新しいテーマが公開されたら本番は最新に戻るので、手順 7 の確かめだけして終わり、やり直すかは改めて決める。
- リポジトリの一番上の、同じ bash の端末で続けて流す（zsh なら先に `bash` と打つ）。`parameter null or not set` か `STOP` が出たら、その先へ進まない。

**1. 戻し先を選ぶ**（develop の checkout で、`git fetch origin` の後）

```bash
R=taichiiiiiiii/automatic-paper-search; SITE=https://paperpilot.pages.dev
gh api "repos/${R:?}/deployments?environment=cloudflare-pages-production&per_page=5" \
  --jq '.[] | [.created_at, .sha, .payload.release_kind, .payload.cf_deployment_id] | @tsv'
```

次の 1 行目の `''` の中に値を入れてから流す。`CUR` = 1 行目の sha、`BACK` = `CUR` と違う、いちばん新しい sha、`CFB` = `BACK` の行の `cf_deployment_id`。

```bash
CUR='' BACK='' CFB=''
: "${R:?}" "${SITE:?}" "${CUR:?}" "${BACK:?}" "${CFB:?}" && [ "$CUR" != "$BACK" ] && echo ok || echo STOP
curl -s "${SITE:?}/_paperpilot-deployment.json"
SERVED=(data/published data/config/conference-copy data/config/theme_adjacent_nodes.json apps/web packages/core schemas pnpm-lock.yaml package.json)
git diff --stat "${CUR:?}" origin/develop -- "${SERVED[@]}"
```

`ok` が出て、`source_sha` が `CUR` で、`git diff` が空なこと（空でなければ、帰りに新しい変更も一緒に出る。先に `pages.yml` を流す）。

**2. 今の版と戻し先を比べる**（読むだけ）

```bash
: "${R:?}" "${SITE:?}" "${CUR:?}" "${BACK:?}" "${CFB:?}" && echo ok
git diff --stat "${BACK:?}" "${CUR:?}" -- "${SERVED[@]}"
: "${CFB:?}" && pnpm exec tsx apps/pipeline/src/release/cli.ts validate smoke "https://${CFB%%-*}.paperpilot.pages.dev" "${BACK:?}" \
  --expect-404 /__pp_smoke_missing__/ --expect-redirect /iclr-2026/lineage.html=/iclr-2026/lineage/
for s in "${CUR:?}" "${BACK:?}"; do
  run=$(gh api "repos/${R:?}/actions/artifacts?name=cf-pages-$s" --jq '.artifacts[0].workflow_run.id')
  gh run download "${run:?}" -R "${R:?}" -n "cf-pages-$s" -D "cmp/$s"
done
diff -rq "cmp/${BACK:?}" "cmp/${CUR:?}" | grep -vE '(\.html|/index\.txt) differ$'
```

- 合格: `ok` が出る。`git diff --stat` が**空**（空でなければ、その差を手順 4 の承認のコメントに書く。下の `diff` は HTML の文だけの違いを隠すので、ここで見る）。smoke が通る（戻し先がまだ Cloudflare にあり、戻した後と同じ検査に通る）。`diff` に残るのは `_paperpilot-deployment.json`、`_next/static/<ビルドの id>`、`webpack-*.js` だけ（HTML と `index.txt` はビルドの id が入るので毎回違う）。
- JSON・CSS・ほかの js・`_headers`・`_redirects` が違えば、読み手に見える差がある。その差を承認のコメントに書くか、別の版を選ぶ。
- 成果物は 14 日で消える。無ければ `git diff` で決める。
- 例（2026-12-28）: `BACK=cc6991f3…`・`CUR=ccee0de8…` は、上の 3 種類と HTML・`index.txt` のほかに差が無かった。

**3. 列が空なのを見る**

```bash
for s in in_progress queued pending waiting; do gh run list -R "${R:?}" --status $s -L 20; done
```

`pages`・`theme-on-demand`・`regen-*`・`theme-feeds`・`collect-*`・`conference-*` が無いこと。上の「取り消しの試し」も流し、`would cancel` が無いこと。

**4. ☐ 承認（ここまでは読むだけ。ここから本番が変わる）**

Issue #1077 に `BACK`・`CUR`・手順 2 の差・始める時刻を書き、**オーナーが「ロールバックを承認」と答えるまで進まない。** environment に承認者の設定は無いので、手順 5 の命令が通ればそのまま本番が切り替わる。承認が出たら、`ROLLBACK_OK=` に続けて `BACK` の sha を手で打つ。打つまで手順 5 は `STOP` で終わる。

**5. 戻す**

起動はこの 1 行だけ（承認 1 回で 1 回だけ動く）:

```bash
: "${R:?}" "${SITE:?}" "${CUR:?}" "${BACK:?}" "${CFB:?}" && [ "$ROLLBACK_OK" = "$BACK" ] && SINCE=$(date -u +%Y-%m-%dT%H:%M:%SZ) && gh workflow run pages-rollback.yml -R "$R" --ref develop -f target_sha="$BACK" -f confirm=ROLLBACK && ROLLBACK_OK='' || echo 'STOP: 起動していないか、起動を確かめられない'
```

起動した後の run を取る。`RUN=` の後が空なら、まだ出ていないので数秒おいてもう一度流す（1 分たっても空なら、`gh run list` の一覧で始まりの時刻が起動の後のものを選び、`RUN` に手で入れる）:

```bash
RUN=$(gh run list -R "${R:?}" --workflow pages-rollback.yml -L 1 --json databaseId,createdAt --jq ".[] | select(.createdAt >= \"${SINCE:?}\") | .databaseId"); echo "RUN=$RUN"
```

番号が出てから見る:

```bash
gh run watch "${RUN:?}" -R "${R:?}"
```

- **やめるなら**、`apply / rollback` の「Roll back to the known-good Cloudflare deployment」が始まる前に `gh run cancel "${RUN:?}" -R "${R:?}"`。本番は変わっていない。
- その step の後は取り消さない（本番は切り替わり、記録だけが欠ける）。すぐ手順 7 で最新へ帰る。
- 赤くなったら、今どちらの版かを **5 分見続けて**から、下の表へ（切り替わりは遅れて見えることがあるので、1 回では決めない）:

```bash
for i in $(seq 21); do curl -s "${SITE:?}/_paperpilot-deployment.json" | jq -r .source_sha; sleep 15; done
```

**6. 戻ったことを確かめる**

- `_paperpilot-deployment.json` の `source_sha` が `BACK`。トップ・テーマの一覧・テーマを 1 つ、ブラウザで開く。
- 手順 1 の一覧の 1 行目が `BACK` で `rollback`。その id の `gh api "repos/${R:?}/deployments/<id>/statuses" --jq '[.[].state]'` が `["success"]`。
- 記録の `cf_deployment_id` が `CFB` と同じか新しい id かを #1077 に書く（Cloudflare の答えの形は最初の実行で初めて分かる）。
- `prod-e2e` は自動で始まる。成功を待たずに手順 7 へ進んでよい（後の run が前の run を取り消す）。

**7. 最新へ帰る**

```bash
gh workflow run pages.yml -R "${R:?}" --ref develop
```

- `pages` の run が成功し、`source_sha` が `git rev-parse origin/develop`、一覧の 1 行目がその sha で `normal`、続く `prod-e2e` が成功。
- **`pages-rollback.yml` で帰るのは、`pages.yml` が失敗したときだけ**: `gh workflow run pages-rollback.yml -R "${R:?}" --ref develop -f target_sha="${CUR:?}" -f confirm=ROLLBACK`。記録が `rollback` になり、見張りの「本番の遅れ」が 24 時間黙る。原因を直したら `pages.yml` を流して終える。
- どちらも動かなければ、Cloudflare の画面（Pages → `paperpilot` → Deployments → `CUR` の版 → Rollback to this deployment）。GitHub には記録されない。

**8. 記録**: 各手順の時刻と run の id を #1077 に書き、develop への merge を再開する。次の日の 09:30 JST の後、見張りの Issue に `prod-lag` が無いことを見る。

### 戻すときに止まりうる所（#1077 で全部の道を読んだ結果）

| 所 | 止まる条件 | 本番 | すること |
|---|---|---|---|
| 戻し先の確かめ | 記録が無い版（smoke か `full-validation` が赤だった release）、develop に無い sha | 変わらない | 別の版を選ぶ |
| 同上 | 90 日より前の版。GitHub は古い状態を 90 日で消すので、`inactive` だけが残り、成功した証が無くなる | 変わらない | 新しい版を選ぶ。どうしても要るなら Cloudflare の画面 |
| `cf-verify-deployment` | 版が Cloudflare から消えた（公式には、30 日より前で、プレビューも数えた新しい 100 件の外なら消える）、token の失効 | 変わらない | 新しい版を選ぶ・token を直す |
| 列で待つ | 始まった release と theme-on-demand の release が先に終わる | まだ変わらない | 待つ |
| `cf-rollback` | Cloudflare が断る（今出ている版を選んだときの答えは未確認） | marker を 5 分見て決める（手順 5） | 5 分ずっと `CUR` なら変わっていない。`BACK` になったら、**赤でも本番は切り替わり、記録だけが無い**。どちらでも `cf-rollback` はやり直さず、`BACK` なら手順 7 へ |
| `smoke` | 戻した後に、**今の develop の検査**を古い版にかける。検査より古い版は落ちうる | 戻っている。記録が無い | 先に手順 2 の smoke で分かる。一時の失敗なら下の「やり直し」 |
| `record` | GitHub の API の失敗 | 戻っている。記録が無い | 下の「やり直し」。できなければ手順 7。記録が無い間、見張りは新しい版が出ていると思い込む |
| 戻した後 | **ロールバックを保つ仕組みは無い。** merge、訪問者のテーマの依頼、毎日の `regen-retry`、月曜の `theme-feeds` のどれかが公開に成功すると、断られずに develop の内容に戻る（知らせも無い。Issue #1079） | 最新に戻る | 悪い変更を先に develop から外す。訪問者の依頼は KV `accepting=false` |
| 同上 | まだ `release` の job が無い `pages` の run（前の `pages` の後ろで待つもの）は `cancel_pending` が取り消さない | 後で最新に戻る | 戻す前に手順 3 で見る |
| 見張り | ロールバックの後 24 時間は「本番の遅れ」を見ない。その後も、戻した後に入った変更だけを知らせる。戻したまま忘れても知らせは無い | — | 直ったら必ず `pages.yml` |

**やり直し**は、`smoke` か `record` だけが赤で、marker が今も `BACK` で、戻した後に release が 1 つも動いていないときだけ（`gh run list` で見る）。ほかの版が出た後にやり直すと、うその記録が残る。当てはまらなければ、やり直さず手順 7 へ。

```bash
[ "$(curl -s "${SITE:?}/_paperpilot-deployment.json" | jq -r .source_sha)" = "${BACK:?}" ] && gh run rerun "${RUN:?}" -R "${R:?}" --failed || echo 'STOP: やり直していない。手順 7 へ'
```

- 戻している間、develop にだけあるテーマを頼まれると、Worker は「もうある」と答えるが、ページは最新へ帰るまで無い。
- data-only の公開（`dataOnly.ts`）は、戻した後は戻した版、帰った後は最新の版を基準に選ぶ。

### 本番のロールバックはどちらを使うか（#1067、design 57 §19.7.8）

段階 4（Cloudflare から本番に公開する）が始まると、本番を戻す道が 2 つになります。**ただし、この段ではどちらも先に使いません。先に使うのは git**（下の表の 1 行目）です。開ける PR（#1082）が開くのは公開の仕事だけで、prod のロールバックの仕事は断ったままです。`pages-rollback.yml` は本番で未確認の予備です。

| 戻したい版 | 使う道 | 何が戻るか |
|---|---|---|
| **悪い変更を外したい（ふだんはこれ）** | **git: develop で revert か取り下げの PR → `pages.yml`** | develop と本番の両方。後から来た良い変更は残る |
| 記録済みの前の版へ、サイト全体（git の道が使えないとき） | `pages-rollback.yml`（予備。上の手順） | Pages の配る中身だけ。develop は動かない（先に develop を直すか止める） |
| Cloudflare が公開した版（Publisher DO が記録した prod の版） | prod のロールバックの仕事（`prod-rollback.ts`、入口を作る PR まで呼べない。#1082 の後も） | 指し先がすぐその版に戻り、仕事が develop に前向きの commit Vr を足す（develop の履歴は書き換えない） |

- prod のロールバックの仕事は、戻す先の版の**公開されていたバイトそのもの**を develop に戻します。悪い版の後に**別のテーマ**が公開された、bot や人が配るファイルを変えた（**戻すテーマ自身を後から直した場合も**）、という場合は develop に何も書かずに止まって（`stuck`）知らせます（後から来たものを巻き戻さない）。出口は下の表。
- **指し先は先に動く**: `rollback` が答えた時点で、読み手は Vp を見ます。Vp より後の版は、悪いと名指していない良い版（別テーマの公開）も**その時から読み手に見えなくなります**。仕事が `stuck`・`held` で止まっても同じです。同時に `*` の hold が立ち、prod の公開は出口を終えるまで全部止まります。
- **先に計画を読む**: 仕事に `{"channel":"prod","to_version_id":"<Vp>"}`（`rollback_id` の代わり）を渡すと、指し先が動く前に計画だけを答えます（`stage: "dry_run"`、何も書かない。cursor・新しさ・object のバイトの確かめを含む）。`plan.hidden_from_readers` が読み手から見えなくなる版とテーマ、`plan.outcome` が `revert`・`unchanged`・`held`・`stuck` の見込み、`plan.to_commit` が Vp の develop の commit です。`plan.pointer_version_id` を、始めるときに `rollback` の `expected_pointer_version_id` に入れると、計画の後に新しい版が出ていたら 409 `pointer_version_moved` で断ります（何も変わらない。計画を読み直す。答えの `pointer_version_id` が戻す先の版なら、前の `rollback` がもう通っています）。
- **悪い版の名指し**: Vp の後に 2 つ以上の版が出ているときは、`bad_version_ids` を付けないと 409 `bad_version_ids_required` で断ります（何も変わらない。答えの `versions` に版とテーマ）。良い版を一覧から外して始めると、仕事はそのテーマを巻き戻さず、版の id を挙げて `stuck` で止まります。全部を Vp に戻してよいときだけ全部を名指します。
- **取り下げたものに注意**: 削除・訂正の依頼で消した内容を含む、消す前の版を Vp に選ぶと、その内容がすぐまた配られます。取り下げより後の版を選んでください。
- 始められるのは運用者だけ。既定は確かめだけ（`apply` なし: 何をするかを答えるだけで、何も書かない。答えは成功と読めない `ok: false, stage: "dry_run"`）。書くのは `apply: true` のときだけ。
- **prod のロールバックの記録が終わっていない間（`GET /api/publisher/state` の `rollbacks` に `channel: "prod"` の行がある間。`reverting`・`stuck`・`held` のどれでも）は `pages-rollback.yml` を流さない。** `rollback_hold` は**影の hold でも `true`** になるので、これだけで判断しません。影の hold は `pages-rollback.yml` を止める理由になりません（prod のロールバックは始められないので、今この理由で止まることはありません）。Pages のロールバックは DO の記録も hold も外さないので、止まった状態の出口にはなりません。どちらが配っているかも分からなくなります。
- hold の間は「直したテーマを新しく公開する」ことはできません（公開の依頼は渡されずに待つ）。先に下の出口を終えます。

**止まったときの出口**（hold が立ったままでも動くものだけ。どれも PR 1 つと CI の時間がかかります。各行のテストは `apps/api/test/publisher/prodRollback1067.test.ts`）

| 状態 | 出口 | 結果 | テスト |
|---|---|---|---|
| `stuck`（A: 全部 Vp に戻してよい） | 1. 人の PR で、develop の配るファイル全部を Vp と同じバイトにする（元は `plan.to_commit`）。2. `retry_rollback` に `rollback_id`。3. 仕事を `apply: true` でもう一度 → `unchanged` | hold が外れ、公開が再開する。**後から来た良い変更も消える**ので、要るものは作り直す | `exit A (stuck)` |
| `stuck`（B: 後の良い変更を残す） | 1. 人の PR で、悪いテーマと集計だけを直す。2. `clear_rollback_hold` に `rollback_id` と `reverted_tip`（直した後の develop の先端）。3. **ちょうどその先端から作った**次の prod の版が出る | 読み手は 3 が終わるまで Vp のまま。3 の後、残した良い変更がまた見える。その前に develop が進んだら 409 `tip_not_reverted_tip` なので、新しい先端を確かめて 2 をやり直す | `exit B (stuck)` |
| `held`（悪い版が足したファイルが残る） | 1. 人の PR で `held_slugs` のテーマの、Vp に無いファイルを消す。2. `retry_rollback`。3. 仕事をもう一度 → `reverted`（か `unchanged`） | hold が外れ、公開が再開する。`clear_rollback_hold` は 409 `rollback_held_use_retry` | `exit C (held)` |
| `reverting` のまま進まない（Vp の目録・記録した値が壊れ、仕事が `stage: "evidence"` で断る） | `mark_rollback_stuck` に `rollback_id` と `force: true`、そのあと B | B と同じ | `exit D` |

- `item_outcome: "retry"`・`"deferred"` は止まったのではありません。同じ本文でもう一度呼びます（`target_not_ready` は 60 秒ほど待つ）。develop が途中で動いたとき（`not_fast_forward`）もこれで、新しい先端で計画し直します。`retry` は 3 回、`deferred` は最初の待ちから 30 分で終わらなければ `stuck` になり、知らせが 1 回出ます（その回の答えは `retries_exhausted`・`waits_exhausted`）。
- **まだ無いもの（prod を開く前に要る）**: ロールバックの仕事を呼ぶ入口（route）と、prod の rebuild の仕事。B の 3 は、rebuild の仕事が無い間は、**新しいテーマの公開の依頼**が通ったときだけ起きます。B・A の「公開の再開」のテストは DO の操作を順に呼んで確かめたもので、本物の公開の仕事（`prod-publish.ts`）と Container を通した練習はしていません。hold の間に待った依頼は 30 分の決まり（D-57-37）で出せなくなることがあり、その場合は頼み直します。

## 運用: 削除・訂正の依頼

- 窓口は GitHub の非公開の報告（[Report a vulnerability](https://github.com/taichiiiiiiii/automatic-paper-search/security/advisories/new)、リポジトリ設定で有効化済み）。公開の Issue は誤りの報告用（design 51 D2＝A、2026-10-11）。
- 手順（受付 → 3 営業日以内に一時非表示 → 判断 → 記録）と記録表は [`docs/policy/takedown.md`](../policy/takedown.md)。テーマなら、非表示でも取り下げでも**最初に自動 11 の (1)（`fresh_drop`）**。窓口の説明は [`SECURITY.md`](../../SECURITY.md)、データのライセンスは [`NOTICE.md`](../../NOTICE.md)。
- 独自ドメインを用意したら、メールの窓口（Cloudflare Email Routing）を足し、`SECURITY.md`・サイトの「仕組み」#privacy・フッターのリンクを更新する。

## 運用: 段階 2 の pipeline Worker（`paperpilot-pipeline`、#816・#819）

本番の Worker `paperpilot-themes`（`apps/api/wrangler.jsonc`、develop への merge で Workers Builds が出す）とは別の Worker です。設定は `apps/api/wrangler.pipeline.jsonc` だけにあり、deploy は GitHub の `pipeline-deploy.yml`（手動実行と、repo の変数 `PAPERPILOT_PIPELINE_AUTO_DEPLOY` が `on` のときの develop への push。下の「自動の配備」）で行います。この設定の `wrangler deploy`（`--dry-run` も）は image を Docker で build するので、手元の Mac では実行しない。下の手順の ☐ はオーナーの承認が要る操作です。

### 前提（一度だけ）

1. ☐ Workers Paid（Containers に必要）。`cd apps/api && pnpm exec wrangler containers list` が「requires the Workers Paid plan」と答えないこと。
2. ☐ Cloudflare の API トークン（Account API Tokens または My Profile → API Tokens → Create Custom Token）。権限（Account の権限だけ。Zone・User の権限は要らない）:
   - Account → **Containers → Edit**（image の push の資格情報 `…/containers/registries/…/credentials`、Container application の作成・更新 `…/containers/applications`、`…/containers/me`。wrangler 4.147 の deploy が使うのはこの scope だけで、`Cloudchamber` の権限は `wrangler cloudchamber …` の命令にしか使わない）
   - Account → **Workers Scripts → Edit**（Worker の upload・workers.dev・Durable Object の migration・cross-script binding・`secret put`/`secret list`）。新しい権限の画面で選ぶときは Workers の **Admin**（製品の scope）。最初の deploy は Worker `paperpilot-pipeline` を新しく作るので、Editor（「既存の Worker だけ」）では足りない。2 回目以降は Editor でよい
   - Account Resources: このアカウント（`855c20d8…`）だけ。期限は任意（付けたら下の「秘密と期限」の表に書く）
   - `Account Settings Read` は要らない（workflow が `CLOUDFLARE_ACCOUNT_ID` を渡すので、wrangler はアカウントを探さない）。最初の deploy が 403 を返したら、エラーに出た URL の権限だけを足す
   - #845 で設定に R2 の binding（既にある非公開バケット `paperpilot-pipeline-shadow`、名前つき）が入った。名前のある binding の deploy は R2 の API を呼ばない見込みだが未確認。deploy が R2 の権限で 403 を返したら、Account → **Workers R2 Storage → Read** だけを足す（バケットは作らない・消さない）
3. ☐ GitHub の environment `cloudflare-pipeline-deploy`（Settings → Environments。Deployment branches は `develop` だけ）に、環境の secret `CLOUDFLARE_PIPELINE_DEPLOY_TOKEN` として 2. のトークンを入れる（`pbpaste | gh secret set CLOUDFLARE_PIPELINE_DEPLOY_TOKEN --env cloudflare-pipeline-deploy`。値は表示しない）。
4. リポジトリの secret `PAPERPILOT_S2_API_KEY`・`PAPERPILOT_OPENALEX_API_KEY`・`PAPERPILOT_PACER_TOKEN`（`paperpilot-themes` の `PACER_TOKEN` と同じ値）・`PAPERPILOT_PIPELINE_TOKEN` があること（`gh secret list` で名前だけ確かめる）。

完了の確認: `pipeline-deploy` の run 51467949726 が 2026-12-24（JST）に成功している。

### deploy（☐ 承認。毎回）

1. 動いている run が 0 本であることを確かめる（初回は不要）: 両方の slot で `status` が `running: false`（下の「状態を見る」）。
2. `gh workflow run pipeline-deploy.yml --ref develop`（`-f sync_secrets=false` で secret を写さず deploy だけ）。
3. `gh run watch <id>` で緑を待つ。workflow がすること:
   - secret の名前が空でないことを先に確かめる（無ければ何も deploy しない）
   - develop の先端（job が始まった時点）を checkout し、その sha を image の `GIT_SHA` に入れる（#1036・#1043）
   - pipeline の Container が 1 つも動いていないのを待つ（下の「自動の配備」。最大 100 分、過ぎたら deploy せずに失敗）
   - `wrangler deploy -c wrangler.pipeline.jsonc --message <sha>`（runner の Docker で image を build して Cloudflare の registry に push。初回は数分）
   - 有効な版が 100% この run の版で、その版の message が sha、image がこの run の作った digest であることを確かめる（#1043）
   - `sync_secrets` が true なら、`EGRESS_S2_API_KEY`・`EGRESS_OPENALEX_API_KEY`・`PACER_TOKEN`・`PIPELINE_TOKEN` を GitHub の secret から、`EGRESS_PACER_ORIGIN` を `https://paperpilot-themes.puuptdbkh082.workers.dev` として、標準入力だけで `wrangler secret put` する
   - **`PIPELINE_ENABLED`・`EGRESS_PACER_ENABLED` は書かない**（オフのまま。前にオーナーが入れていれば、そのまま残る）
   - secret の名前だけを一覧し、`GET /api/pipeline/status` が Worker 自身の 404（本文 `Not Found`）であることを確かめる（`PIPELINE_ENABLED` が既にあれば 401 を期待）
4. 手元で確かめる（読むだけ）:
   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' https://paperpilot-pipeline.puuptdbkh082.workers.dev/api/pipeline/status   # 404
   curl -s https://paperpilot-themes.puuptdbkh082.workers.dev/api/health                                             # 本番は変わらない
   cd apps/api && pnpm exec wrangler deployments list --name paperpilot-pipeline
   pnpm exec wrangler containers list
   ```
5. deploy は transaction ではない（Cloudflare の文書）: image の push の後で失敗すると、新しい Worker の版だけが有効になりうる。フラグが off なので外からは 404 のまま。直して workflow を出し直す。

**pipeline を戻すときは Worker とコンテナイメージを一緒に戻す**（#921・#922 以降）。今のイメージのラッパーは `gate_verdict` に `overlap`・`retried`・`wait_ms` を付ける。#922 より前の Worker はこの知らないキーを持つ要約を弾く（`invalid_summary`）ので、Worker だけを戻す（`wrangler rollback`。イメージは新しいまま）と、ゲートのある run の要約が `/status` に残らない。戻すときは develop で該当の変更を revert して `pipeline-deploy.yml` を流し、両方を出し直す（自動の配備が on なら、revert の merge で配られる）。

**`wrangler rollback`（版を直接戻す操作）の前に、必ず自動の配備を止める**: `gh variable set PAPERPILOT_PIPELINE_AUTO_DEPLOY --body off`。on のままだと、次の develop の push（paths に当たるもの）が develop の先端を配り、戻した版を上書きする。待っている run があっても job の `if` は始まる時点で変数を読むので、off にすれば skip する（すでに動いている deploy は止まらないので、終わるのを待つか取り消す）。戻した原因を develop で直してから on に戻す。

### 自動の配備（develop への push、#1043・design 57 §19.6 PR-b・D-57-4）

image の形の関門（`gate.code: "image"`）は、develop のずれの集合が image と 1 バイトでも違うと `code_drift` で止まる。そこで develop への push で image と Worker を配る。

- **いつ動くか**: develop への push のうち、`docker/pipeline/Dockerfile` の COPY の元（ルートの `package.json`・`pnpm-lock.yaml`・`pnpm-workspace.yaml`・`tsconfig.base.json`・`biome.json`、`packages/**`・`apps/**`（Worker の `apps/api` を含む）・`schemas/**`・`data/config/**`）と、配備を動かすもの（`docker/pipeline/**`・`.dockerignore`・この workflow・`.github/actions/setup-pnpm/**`）を変えたものだけ。公開データ・state・docs だけの push（bot のデータの commit はすべてこれ）では動かない。一覧は `r1043-pipeline-auto-deploy.test.ts` が Dockerfile・ずれの集合・追跡しているファイルと突き合わせて固定する。
- **止め方（kill switch）**: repo の変数 `PAPERPILOT_PIPELINE_AUTO_DEPLOY` が `on` のときだけ push で配る（無い・ほかの値なら job は skip）。**比較は大文字小文字を区別しない**（GitHub の `==` の決まり。`ON`・`On` でも on になる）ので、止めるときは `off` にするか変数を消す。入れる: `gh variable set PAPERPILOT_PIPELINE_AUTO_DEPLOY --body on`、止める: `gh variable set PAPERPILOT_PIPELINE_AUTO_DEPLOY --body off`。手動の dispatch は変数に関係なく動く。
- **続けて push されたとき**: concurrency の group は 1 つで、動いている配備は取り消さない（`cancel-in-progress: false`）。GitHub は待っている run を group に 1 つだけ残し、新しい push の run で置き換えるので、最後に動くのは最新の run。各 run は job が始まった時点の develop の先端を配るので、最後の配備は必ず最新の develop（古い run の再実行でも古い版には戻らない）。変数が off の push の run は別の group に入るので、待っている手動の dispatch を置き換えない。逆に、待っている dispatch（`sync_secrets=true`）は、後から来た on の push の run に置き換えられることがある。そのときは secret を写す dispatch をもう一度流す。
- **秘密**: push では写さない（`sync_secrets` は dispatch の入力だけ）。`PIPELINE_ENABLED`・`EGRESS_PACER_ENABLED` には触れない。
- **動いている run を壊さないこと**: `durable_object` の scheduling policy では、deploy は動いている Container を置き換えない（Cloudflare の文書: アプリ全体の rollout に加わらず、動いている instance は起動時の image のまま。SIGTERM→15 分→SIGKILL の置き換えは `default` policy の rollout の話）。ただし新しい Worker の版で、その Container を持つ Durable Object がリセットされる（既定の deferred: 動き続けていれば最長 300 秒後。メモリの状態は消え、そのとき途中の呼び出しは「reset because its code was updated」で失敗する）。#871 で inactivity timeout は constructor で張り直すが、書きかけの出力（`InflightOutputs`）や途中の egress の確かめは失われうる。だから配る前に、Cloudflare の instance の一覧（`wrangler containers instances <app id> --json --per-page 100`、名前と状態だけ。deploy の token で読め、`PIPELINE_ENABLED` に関係しない。`/status` は `PIPELINE_ENABLED` が無いと 404 なので使えない）で、どの slot も `inactive`・`stopped`・`failed` になるまで 30 秒ごとに待つ。判定は名前の完全一致（集合に入っているか。部分文字列の判定ではない）で、`active`・`stop`・空の状態・未知の状態は「動いている」と数える。一覧はページに分かれる（wrangler 4.147 は `--json` だけだと先頭の 1 ページしか出さず、続きがあるかも分からない）ので、`--per-page 100` で出る `result_info.next_page_token` を `--page-token` に渡して最後のページまで読む。そのページの形でない答え・同じ token の繰り返し・50 ページ超・読めないとき（3 回やり直し）は配らずに失敗する。最大 6000 秒（run の上限 90 分＋10 分）。過ぎたら deploy せずに失敗し、report の job が知らせる（次の push か dispatch で配る）。待ちと deploy の間（build の約 2 分）に始めた run は守れないので、配備の後にもう一度一覧を読み、動いていたら、または読めなかったら、秘密の写しと off の確かめのあとで job を失敗にする（下の「配った後の確かめ」）。
- **運用者の測定の窓を割らない（push だけ）**: `PIPELINE_ENABLED` が Worker の secret に入っている間は、運用者の測定の窓（影の run を回している間）とみなす。push の run は、同じ 6000 秒の中で、`wrangler secret list -c wrangler.pipeline.jsonc --name paperpilot-pipeline --format json`（名前だけ。値は返らない）に `PIPELINE_ENABLED` が無くなるまで 30 秒ごとに待ってから配る（名前は完全一致。Container の待ちと一緒に判定する）。名前の一覧が読めない・形が違うときは窓の有無が分からないので、配らずに失敗する。手動の dispatch は窓の中でも動く（運用者が明示した操作なので）。窓が入っているときは `::notice::` で「このまま配る」と表示し、一覧が読めなくても進む（配備の最後の step が同じ一覧を読む）。dispatch でも Container が動いている間は待つ。長い窓の間は push の run が group を塞ぎ（最大 100 分）、過ぎたら失敗して issue になる。窓を閉じたあと次の push か dispatch で配る。
- **一覧に Container のアプリが無いとき**: 失敗する。`wrangler containers list --json` も 1 ページ目しか出さないので「一覧に無い」は「無い」の証明にならない。初めての deploy だと分かるのは、`wrangler deployments status --name paperpilot-pipeline` が Cloudflare の「この Worker は無い」（コード 10007）を返したときだけ。そのときは待たずに進む。
- **配った後の確かめ**: deploy の出力の `Current Version ID` と image の digest を読み、`wrangler deployments status --json` が 100% その版、`wrangler versions view <版> --json` の `workers/message` が配った sha、`containers[].images.base` がその digest であることを確かめる（secret の put は新しい版を作るので、その前に確かめる）。**止めるもの・止めないもの**: 版が違う（100% でない・message や image が違う）ときだけ、その場で失敗して後の secret の put に進まない（違うコードの上に secret の新しい版を重ねないため）。配った後の一覧で動いている Container が見つかったとき、または一覧が読めなかったときは、配った版そのものは正しいので、この step は通して記録だけ残す（出力 `late`）。明示された secret の写し（dispatch の `sync_secrets`）と off の確かめは動き、最後の step がその記録で job を失敗にする。ここで止めると、新しい Worker に secret が入らないまま残るため。失敗は report の job が issue にする。image の中の記録の revision は、次の image の形の run の `/status` の `imageCode`（と開始時の `PAPERPILOT_RUN_IMAGE_CODE` 行）で確かめる（「image の記録の revision（#1036）」の項）。
- **知らせ**: deploy の job が失敗（時間切れ・取り消しも）したら、report の job が label `pipeline-deploy` の issue を 1 つ開くか、開いているものに書き足す。オーナーを @ で呼ぶのは issue を**開くときだけ**（GitHub がメールする）。同じ失敗が続くときは、その issue か bot の最後の書き込みから 6 時間たってからだけ、呼ばずに書き足す。触るのは「github-actions が作った、タイトルがちょうど `PaperPilot pipeline の配備: 失敗` の、開いている issue」だけで、人が作った同じ label の issue は書き足しも閉じもしない。次に成功したら閉じる。置き換えられて始まらなかった run は知らせない。本番の Worker の見張り（`apps/api/src/watchdog`）はこの workflow をまだ見ていない（本番 Worker の変更になるので別の PR）。
- **時間（D-57-4 の 30 分）**: 手動の配備の実測は 2 回（2026-12-27、run 52107931634 と 52119449650）で、run の作成から終わりまで 3 分 5 秒と 3 分 13 秒（deploy の step が 2 分 16 秒・2 分 18 秒。52119449650 では image の build と push が約 1 分 22 秒、Cloudflare の準備が約 53 秒）。push から配り終わるまでは、待ちなしで約 3.5 分、ほかの配備の途中に push したとき最大で約 7 分（動いているもの＋自分）。動いている Container の待ちは別（影の run は運用者の窓の中だけ）。HuggingFace の Gateway timeout（Dockerfile の step 12）は自動では再実行しないので、知らせを見て `gh run rerun <id> --failed`。
- **費用**: 公開 repo の GitHub の runner は無料。Cloudflare の Containers は instance が動いている間だけ課金され、配備では instance を起こさない。image の保存は 1 アカウント 50 GB まで（Cloudflare の上限）で、wrangler は古い tag を消さない。2026-12-28 の時点で registry の tag は 22 個（12-22 から）。push の条件に当たる develop の push は過去 30 日で 204 回（1 日の最大 33 回）なので、image の掃除（古い tag の削除、Issue #1049）が動くまで変数を on にしない（下の「on にする前に要ること」）。
- **変数を on にする前に要ること**（次の 3 つ。1 と 2 が済むまで `gh variable set PAPERPILOT_PIPELINE_AUTO_DEPLOY --body on` を実行しない）:
  1. Issue #1049 の image の掃除（古い tag の削除。今の版・戻し用の直近の版・動いている Container の image は残す）が merge されて動いていること。
  2. 手動の dispatch（`gh workflow run pipeline-deploy.yml --ref develop -f sync_secrets=false`）を 1 回流し、deploy の token が `containers list`・`containers instances`・`secret list` を実物で読めると確かめること。push の run の待ちはこれらが読めないと配らずに失敗するので、on の前に 1 回通しておく。
  3. prod のチャネル（Publisher の run）を開く前に、実物の「水抜き」の印（配備待ちの間は新しい start を断る。設計 57 §19.6）を作って測ること。今の待ちは、影の run が運用者の窓の中だけにある前提で、Publisher の run が絶えず動くと待ちが D-57-4 の 30 分を超えうる。
- **後で直すこと（この PR ではしない）**: push の paths の `apps/**` は、image に入らない `apps/web` やテストだけの変更にも当たり、不要な配備（と tag）が増える。Dockerfile の COPY の元と、その中で image に効くものだけに絞るのは、別の PR にする（今の一覧は Dockerfile の COPY の行とテストで完全一致させてあり、広めに取る側に倒してある）。
- **この PR の merge のとき**: 変数がまだ無いので、merge の push で workflow は始まるが job は skip（何も配らない・secret も使わない）。

### 確かめる側の大きさを変えた後に測る・戻す（#1150、設計 57 §19.7.10）

1. merge の後、`gh workflow run pipeline-deploy.yml --ref develop -f sync_secrets=false`。配備が終わるまでの新しい依頼は GitHub へ回る（待たせない・止めなくてよい）。job が赤いときは、配備の途中に始まった run が無いかを先に見る。
2. 公開しない練習を、前の記録があるテーマ（Domain Adaptation・Meta-Learning・Image Super-Resolution）で各 2 本。配備の直後の 1 本目は数えない。練習も 1 日 10 組の枠を使うので、1 日 6 組まで。
3. V の要約の `timing` で `gate_vitest_workers` が 4 であることを確かめ、`gate_stages_ms.G8` と、ゲートの終わりから要約までの時間を比べる。合計の時間では比べない（上流の待ちで大きくゆれる）。
4. 判定。G8 の中央値が 22 秒以下なら続ける。縮みが 5 秒未満、worker が 4 でない、V が起動できない、のどれかなら戻す。
5. 戻す: 大きさだけなら `apps/api/src/pipeline/routed-runs.ts` の `ROUTED_SIZES` を `"standard"` に（#1187 から。A も V も前の大きさに戻る）、全部なら PR を revert する。どちらも PR → merge → 手順 1 の配備。`wrangler rollback` は使わない。急ぐときは遮断器を開く（「自動 6」）と、次の依頼から GitHub で作る。

### メモリを 4 GiB にした後に測る・戻す（#1187、設計 57 §19.7.11）

1. merge の後、`gh workflow run pipeline-deploy.yml --ref develop -f sync_secrets=false`（☐ 承認）。配備が終わるまでの新しい依頼は GitHub へ回る。
2. 公開しない練習を 1 本（「自動 1」の 8）。終わったら `RID` を入れて、すぐ見る（次の組が始まると前の記録は読めない）:

```bash
: "${RID:?}" && rget "rehearsal/status?request_id=$RID" | jq '{result: .row.row.result, a: (.pair.a | {start: .run.startedAt, outcome: .run.outcome, usage: .summary.usage}), v: (.pair.v | {start: .run.startedAt, outcome: .run.outcome, usage: .summary.usage}), v_after_a_s: ((.pair.v.run.startedAt - .pair.a.run.startedAt) / 1000)}'
```

3. 合格: `would_publish`。A も V も `memory_limit_mib` が 4,096 以下（3,500 より上）。これが実際の大きさ。`oom_kills` が 0。`memory_peak_mib` が 3,000 以下。`v_after_a_s` が 90〜100（A が 90 秒より早く終わったときは短い）。
4. `memory_peak_mib` が 3,000 を超える、`oom_kills` が 1 以上、`a_out_of_memory`・`v_out_of_memory`・`a_killed`・`v_killed` で GitHub へ渡った、`start_failed` で起動できない、のどれかなら戻す。`usage` に `memory_peak_mib` が無いときは、その Container では最大を読めないということで、合否は `oom_kills` と結果だけで見る。
5. 戻す: `apps/api/src/pipeline/routed-runs.ts` の `ROUTED_SIZES` を `"standard"` に。V を同時に起こす形へ戻すのは `apps/api/src/theme-route/drive.ts` の `VERIFY_DELAY_MS` を 0 に。どちらも PR → merge。大きさは pipeline の配備（手順 1）も要る。V の時刻は本番 Worker だけなので、merge で配られる。急ぐときは遮断器を開く（「自動 6」）。

### 費用の許し（`COST_PERMIT`、#1194、設計 57 §19.7.12・設計 58 §7.2）

Container を起こす前に、最悪の額を今月の台帳に取り置く仕組み。**今は切。** 値は pipeline の Worker の secret `COST_PERMIT` で、普通の配備では変わらない。

| 値 | 動き |
|---|---|
| 無い・`off`・知らない値 | 何も読まず、何も書かない。今までどおり |
| `record` | 数えるだけ。断らない。台帳が壊れていても起動は変わらない |
| `enforce` | 今月の数が $6.00 を超える起動と、台帳が答えない時の起動を断る。訪問者の依頼は GitHub へ渡る |

**見る**（運用者だけ。`rget` は「変数と関数」。何も変えない）:

```bash
rget cost | jq .
```

- `mode`・`setting`: 今の値と、読めたか（`missing`・`valid`・`invalid`）。`off` の間は `months` が空。
- `months`: 今月と先月。`counted_usd` が上限と比べる数（プランの $5、終わった分、取り置き）、`settled_usd` は終わった分だけ。`would_refuse` は「`enforce` なら断っていた」数、`refused` は断った数、`oldest_held_at` は一番古い取り置きの時刻、`cpu_unknown` は CPU を測れず全部使ったとみなした run の数（止めた run も入る）。請求額ではなく見込み。
- 月が `{"month": …, "error": "unreadable"}` だけなら、その月の台帳が読めない。もう 1 つの月はそのまま見える。今月が読めない時、`record` なら起動は変わらないが、`enforce` なら起動が全部断られる（下の「台帳が読めない」）。
- 503 の `cost_unavailable` は、pipeline の Worker が #1194 より前か、つながっていない。

**`record` にする（☐ 承認）**

1. #1194 の merge の後に `gh workflow run pipeline-deploy.yml --ref develop -f sync_secrets=false` が成功している。`rget cost` が `mode: "off"`・`setting: "missing"`。
2. secret を入れると Worker が新しい版になり、動いている run が壊れうる。遮断器を開き（「自動 6」の 1）、`show` で開いた行が 0、`pair` で `a_busy`・`v_busy` が `false` になるまで待つ。
3. 入れる（リポジトリの一番上で。改行を付けない）:

```bash
( cd apps/api && printf record | pnpm exec wrangler secret put COST_PERMIT -c wrangler.pipeline.jsonc --name paperpilot-pipeline )
```

4. `rget cost` が `mode: "record"`・`setting: "valid"`。`invalid` なら値が違う。3 からやり直す。
5. 遮断器を閉じ、公開しない練習を 1 本（「自動 1」の 8）。動いている間は `runs.rehearsal.held` が 1 か 2、終わった後は `settled` が 2・`held` が 0・`oldest_held_at` が `null`・`cpu_unknown` が 0。

**戻す**: 2 と同じ待ちの後、切るなら

```bash
( cd apps/api && pnpm exec wrangler secret delete COST_PERMIT -c wrangler.pipeline.jsonc --name paperpilot-pipeline )
```

（確認に `y`）。`enforce` から `record` へは、3 をそのまま流す。どちらも 4 で読み戻す。台帳は残り、害は無い。切っていた間に始まった run は数に入らない。

**台帳が読めない（`enforce` の時）**: 直す命令は無い。**`record` に戻す**（上の「戻す」と同じ待ちの後、3 をそのまま流す）。起動はすぐ元どおりになる。台帳の値は消さずに残し、原因を調べる。UTC の次の月になれば新しい台帳で始まるが、月の初めの 30 分は前の月も読む。

**断られた組も、1 日の 10 組に数える**（同じ依頼の出し直しでは増えない）。`enforce` で断りが続いた日は、`pair` の `pairs_today` も見る。

**`enforce` にする前に**（別の承認が要る）: `record` で 1 か月数え、Cloudflare の請求の画面の使用量と比べる。数えた方が少なければ直すまで入れない。入れ方は 3 の `record` を `enforce` に替えるだけ。本番の Worker も #1194 の後の版であること（前の版は、枠が埋まったことを故障と数えて遮断器を開く）。

### 非公開の生成の台帳（`PrivateLedger`、#1203、設計 58 §5.4）

**今することは無い。** コードはあるが、どの Worker もクラスを export せず、migration も binding も無い。`pipeline-deploy` を流してもクラスは登録されず、前の版への戻し方も変わらない。受付もコードで閉じてある。

**登録するのは PR 5c。** 使い始める直前に、次の 3 つだけの PR を 1 本作り、**それだけを配備する**:

1. `apps/api/src/pipeline/worker.ts` に `export { PrivateLedger } from "./private-object.js";`
2. `apps/api/wrangler.pipeline.jsonc` の `migrations` の**末尾**に `{ "tag": "v2", "new_sqlite_classes": ["PrivateLedger"] }`。`v1` の行は変えない。
3. 「登録されていない」ことを見るテスト（`privateLedger1203.test.ts` の "no deploy registers the class"、`pipeline.test.ts` の migration と export）を直す。

アカウントの Worker からの binding（`script_name: "paperpilot-pipeline"`）は、この配備が済んだ後の PR で足す。

**配る前**: いつもの `pipeline-deploy` と同じ（遮断器を開き、動いている run が無いことを見る）。**配った後**: `rget cost` と、公開しない練習 1 本（「自動 1」の 8）が前と同じことを見る。空のクラスが 1 つ増えるだけで、`PipelineContainer` のデータ（費用の台帳、1 日の組の数）には触れない。Cloudflare 上での登録はまだ試していない。

**`v2` を配った後は、戻し方が変わる**:

- **それより前の版へ `wrangler rollback` できない**（Cloudflare の制約。DO のクラスを足した版をまたげない）。急いで止めるときは、版を戻さずに遮断器を開く（「自動 6」）。新しい依頼は GitHub で作られる。
- 直すときは develop で直して、もう一度 `pipeline-deploy` を流す。
- **登録の PR をそのまま revert して配らない。** `v2` の行が設定から消えると、wrangler は migration を `v1` から当て直そうとし、`v1` のクラスはもうあるので配備が失敗しうる。戻すときは、クラス・`export`・`v2` の行を残し、ほかを戻す。
- クラスを消すのは別の migration（`deleted_classes`）で、中のデータも消える。

**台帳を前の時点に戻した時**（DO の復元）: **D1 と見比べ終わるまで、15 分ごとの掃除（`sweepOften`）を流さない。** 掃除は台帳の言うとおりに件数を戻すので、古い台帳だと、使った件数まで戻してしまう。

1. 掃除の予定を止め、新しい依頼の受付を閉じてから、台帳を戻す。
2. 台帳の行と D1 の `charges`（`kind = 'build'`、`held` と `spent`）を、番号で見比べる。戻した時点より後に始まった番号は、台帳に無いか、まだ始まっていない形になっている。
3. 違いを直してから、掃除、受付の順に戻す。その日の試みの数（50 回）も古い値に戻っているので、受付を開けるのは翌日（UTC）が安全。

### 古い image を消す（#1049。☐ 承認。deploy を自動にする前に）

`wrangler deploy` は deploy のたびに `wrangler-<base36 ms>` の tag を積み、古い tag を消さない。アカウントの image の上限は 50 GB。測定（2026-12-28、`wrangler containers images list` と registry の manifest）: 22 tag、layer の重複を除くと約 8.7 GB（tag ごとの合計は 10.3 GB）、新しい tag 1 本あたり約 405 MB の増加（共有の下の層は約 80 MB）。上限までは約 100 tag で、deploy が 1 日 7 本なら 2 週間ほど。

- 動かし方: `gh workflow run pipeline-prune-images.yml --ref develop`（既定は dry run。残す・消す・先送りの名前と digest が job のログと summary に出る）。消すのは、その一覧を見てから `-f delete=true`（`-f max_delete=5` が既定、1〜20）。
- deploy との関係: この workflow は自分専用の concurrency group `pipeline-prune-images`（`cancel-in-progress: false`）を持つ。`pipeline-deploy` と group を共有すると、deploy が走っている間に prune を dispatch したとき、待っている（pending の）deploy が取り消されて develop の最新の commit が deploy されなくなるため。代わりに CLI が GitHub API（job の権限 `actions: read`、`GITHUB_TOKEN`）で `pipeline-deploy.yml` の run を `in_progress`・`queued`・`waiting`・`requested`・`pending` の 5 つの状態で読み、1 本でもあれば何も消さず、読めなくても（権限不足・通信失敗・形が違う答え）何も消さない。最初の計画のときと、1 本消す直前ごと（今の版と戻し用の版の digest・instance・tag の digest も同時に読み直す）に確かめる。確かめてから消すまでの数秒の間に deploy が始まる隙間は残る（deploy が積むのは新しい tag で、消す対象は古い tag だけなので、消す tag が今の版・戻し用の版の digest になるのは、その間に版が戻された場合だけ。それも直前の読みで見る）。deploy の最中は dry run も「refused」になる（読み取りだけなので害は無い。deploy が終わってから流す）。
- 残す: 今配っている版の image、新しい 10 版（戻し用。Cloudflare の文書どおり、消した image の版へ戻すとエラーになる）の image、新しい 5 tag、残す digest と同じ digest の tag。`wrangler containers instances` の全ページ（100 件ずつ、`next_page_token` が空になるまで）に `inactive` 以外の行（running・stopped・failed など）があれば何も消さない（instance から image は読めず、durable_object の Container は deploy で入れ替わらないため）。ページが途中で切れる・token が繰り返す・形が違うときも何も消さない。一覧が読めない・tag が `wrangler-<base36>` でない・digest が sha256 でない・今の版の digest が tag に無いときも何も消さない。**戻し用の版（新しい 10 版）が指す image の digest が tag の一覧に無いとき**も何も消さない（`refused: version N names an image that is not in the tag list (…)`）。tag の一覧が欠けているのか、その版がすでに壊れているのかを自動では見分けられないため、安全側に倒す。2026-12-28 に読み取りだけで確かめた時点では、版 74〜83 の digest 3 種類はすべて tag の一覧にあり、これで止まることは無い。止まったとき: tag の一覧を `wrangler containers images list` で確かめる。版 N の image をすでに消していて、その版へ戻す予定が無いと分かっているなら、版 N が新しい 10 版から外れる（新しい deploy が積まれる）まで待つ。`--keep-versions` を下げれば窓から外せるが、戻し用の窓を狭めることになるので、operator が理由を確かめてからにする。理由が分からないうちは流さない。
- 1 回に消すのは最大 `max_delete` 本で、同じ digest の tag は 1 回に 1 本（残りは先送り。registry が `DELETE` で manifest ごと消すのか tag だけ消すのかが未確認で、同じ digest の他の tag の扱いが読めないため、1 回に 1 本ずつにして次の一覧で確かめる）。`--keep-versions` は 5〜10（wrangler の `versions list` は 10 版までしか返さないので、それ以上は効かない）。
- **instance が `stopped`・`failed`・`unhealthy` などで残っている間は、prune は止まったまま**（`refused: an instance is stopped` のように出る。#1046 はこれらを「空き」とみなすが、prune は instance の image を読めないので安全側に倒している）。operator が `wrangler containers instances <app id> --json --per-page 100`（app id は `wrangler containers list --json`）で state を見て、必要なら instance を止める・消す（または deploy で入れ替える）まで、dry run も delete も進まない。自動では直さない。
- 権限: Cloudflare 側に新しいものは要らない。一覧と消去は wrangler が registry の資格（pull・push、5〜10 分）を `POST /accounts/<id>/containers/registries/registry.cloudflare.com/credentials` で作って行う（deploy の push と同じ呼び出し）。token は deploy と同じ（Account: Containers Edit + Workers Scripts Edit）。GitHub 側は job の `actions: read`（deploy の run の一覧だけ）が増える。手元で CLI を流すときは `GITHUB_TOKEN="$(gh auth token)" GITHUB_REPOSITORY=<owner>/<repo>` も要る（無いと deploy の run を読めず refuse する）。
- 消し方（wrangler 4.147 の実装）: tag を指定する。`HEAD /v2/<account>/<repo>/manifests/<tag>` で digest を得て `DELETE …/manifests/<tag>`、続けて `PUT /v2/gc/layers` で使われない layer を回収する。どの版・instance が使っているかを registry が見て断るかは文書にも実装にも無く、確かめていない（断られるとは考えず、上の「残す」で自分で守る）。`PUT /v2/gc/layers` が失敗しても tag は消えており、wrangler は警告を出して終了コード 0 で終わる。その場合 CLI は `gc warning <tag>: wrangler could not finish the layer garbage collection; the tag is deleted, the layers are collected later` の 1 行を出す（layer の回収が済んでいない可能性があるので、容量が減ったかは別に確かめる）。
- **最初の本番の実行（reviewer の手順。いずれも operator の承認が先）**:
  1. `delete` を付けずに dry run を 2 回流し、`KEEP` の先頭が今の版の tag で、`WOULD DELETE` が古い tag だけで、`refused` が無いことを見る（2 回の一覧が同じ、または新しい deploy の分だけ違う）。
  2. `-f delete=true -f max_delete=1` で**1 本だけ**消す。job が成功し、`deleted <tag> <digest>` が 1 行、`deleted 1; N tag(s) remain` が出ること（`ALERT` が無いこと）。
  3. 消した後に読み取りで確かめる: `wrangler containers images list --json` で残す tag（`KEEP` の全部）がそろっていること。残す各 tag の manifest が引けること（registry の `HEAD …/manifests/<tag>` が 200 で、`Docker-Content-Digest` が dry run の digest と同じ）。残す image の layer（blob）が引けること（manifest の各 layer の `HEAD …/blobs/<digest>` が 200。特に今の版と戻し用の版の image）。`wrangler versions view` で今の版と新しい 10 版が引けること。
  4. 3 がすべてそろったときだけ、次を `max_delete=5` で流す（その後も毎回、同じ 2 の出力と 3 の一部を見る）。`ALERT`・`failed`・`refused before`・`gc warning` が出たら止めて、この節の「失敗したら」を見る。
  5. 容量が減ったかは、`gc warning` が出ていないこと、と、残る tag の manifest の layer サイズの合計（PR #1050 の測定と同じ数え方）が消す前より小さいことで見る。`gc warning` が出たときは、減っていなくても失敗ではない（次の削除で再び回収を試みる）。
- 失敗したら: 消した tag が足りなくなったら、その版へ戻せない。戻すときは develop で `pipeline-deploy.yml` を流し直して image を作り直す。
- deploy の自動化（#1043）につなぐとき（この PR ではつながない）: `pipeline-deploy.yml` の最後に、deploy の成功の後だけ動く別の job を足し、`pipeline-prune-images.yml` を `workflow_call` で呼ぶ（`delete: true`、`max_delete: 5`）。この workflow は自分の group を持つが、deploy の run が（呼び出し側として）まだ `in_progress` の間は「deploy の run がある」と読んで必ず refuse するので、呼び出し方は別途設計が要る（deploy の run が終わった後に dispatch する、など）。先に dry run を何度か手で流し、一覧が毎回「古い 5 本だけ」になることを確かめてから。

### 有効にする（☐ 承認）

1. `( cd apps/api && printf 1 | pnpm exec wrangler secret put PIPELINE_ENABLED -c wrangler.pipeline.jsonc --name paperpilot-pipeline )`（リポジトリの一番上で。`secret put` は image を build しない）。
2. 確かめる（`T` は `PAPERPILOT_PIPELINE_TOKEN` と同じ値の手元の控え。表示しない）:
   ```bash
   U=https://paperpilot-pipeline.puuptdbkh082.workers.dev
   curl -s -o /dev/null -w '%{http_code}\n' -X POST "$U/api/pipeline/status"                 # 401（token なし）
   for s in shadow-0 shadow-1; do
     curl -s -X POST "$U/api/pipeline/status" -H "Authorization: Bearer $T" \
       -H 'content-type: application/json' -d "{\"slot\":\"$s\"}"; echo                     # {"ok":true,"running":false,...}
   done
   ```
3. run を始める（影の生成。公開はしない）: `POST /api/pipeline/start`、本文 `{"slot":"shadow-0","runId":"<英数字・_・- 48 字まで>","lane":"background","args":[<theme CLI の引数>],"features":{…}}`。202 で `runId`。同じ slot に 2 本目は 409（`already_running`、start の途中なら `starting`）。90 分で alarm が止める。引数に `--result-json` は書かない（包みが付ける。書くと 400 `invalid_args`）。
   - **start が 409 になったとき（#906・#907）**: 202 は Container がまだ起動中（`running: false`）でも返る（deploy 直後の初めての起動は 2 分を超えることがある）。
     - `booting` + `retryAfter`（秒。`Retry-After` ヘッダも）: 前の run が起動中かもしれない（start から 360 s の猶予の中。止めた直後の run も含む）。`retryAfter` 秒待ってから、**新しい runId** で start し直す。
     - `stop_required`: 猶予を過ぎても、前の run が動いた証拠（`running: true` を見た・要約が届いた）が無いまま開いている。新しい start はその Container を付け替えないので、先に `POST /api/pipeline/stop` を送る（`wasRunning: false` でも Container は destroy され、記録は `stopped` で閉じ、`stoppedUnconfirmedAt` が付く）。stop は何度送っても同じ（2 回目以降も destroy をもう一度試し、30 s ごとの見張りの alarm を残す）。そのあと start する。止めてから猶予（start から 360 s）が過ぎる前の start は `booting` になるので、`retryAfter` 秒待つ。
     - `run_id_used`: その runId は使い切った（R2 に出力がある、記録と同じ、または intercept の登録まで進んだ試み。`intercept_failed`・`start_failed` の後も）。新しい runId にする。
     - 流れのまとめ: `stop_required` → `stop`（200）→ `status` で `run.outcome: stopped` を確かめる →（`booting` なら `retryAfter` 秒待つ）→ 新しい runId で `start`。止めた run の alarm は上限（start から 90 分）まで 30 s ごとに見て、あとから起きた Container を destroy する。
   - **残るリスク（#908、設計上のもの。テスト `apps/api/test/pipeline/runtimeModel908.test.ts` で確かめた）**:
     - **起動が 360 s を超えた Container**: 確かめられないまま止めた run（`stoppedUnconfirmedAt`）の Container が、start から 360 s（`PIPELINE_START_BOOT_GRACE_MS`）を過ぎてもまだ起動中だと、次の start は通り、その intercept を新しい runId に付け替えうる（Durable Object からは起動中の Container が見えない）。模型では、新しい start の `container.start()` が失敗して 503 `start_failed` になり、記録は古い run のまま、付け替えた intercept の runId は保存中の run ではないので外への通信は全部断られ（`gate_phase_locked`）、古い run の見張りの alarm（上限まで 30 s ごと）が起きた Container を destroy する。理屈の上では、その start の途中、新しい記録を書いた後で `container.start()` の前に Durable Object がリセットされると、新しい記録が開いたまま残り、遅れて起きた古い Container が新しい run の名前で外へ通信し要約を送りうる（上限は新しい run の 90 分）。模型の乱数の並び（200 通り）では一度も起きなかった（その間に追い出しが入る隙が無い）。これまで測った起動はどれも 360 s よりずっと短い（2026-12-24 の deploy 直後の最初の start で、`running: true` を見たのは start から 30 s）。避けるには: 止めた run のあとの start は、start から 360 s 待つだけでなく、`wrangler containers instances` で古い instance が無いこと（inactive）を確かめてからにする。
     - **捨てた intercept 登録の遅れて着く 1 回**: intercept の登録が 120 s を超えて捨てられた試み（503 `intercept_failed`）の、送りかけていた 1 回分の呼び出しが後から着くと、次の run のそのホストだけが古い runId に結びつき、断られる（鍵や通信は漏れない。そのホストが使えないだけ）。`intercept_failed` の後の run で、あるホストだけ 403 `gate_phase_locked` が続くなら、その run を止めて新しい runId で start し直す。遅れて着いたのが `run-result.paperpilot.internal` の分だと、次の run の要約と出力（R2 への PUT）が `stale_run` で断られる。403 は出ず、要約が無いので run の終わりが `unknown` になりうる。
     - **stop が 5xx（`destroy()` の失敗）**: 記録は `stopped` で閉じるが、Container は動いたまま残りうる。もう一度 `stop` を送る（2 回目の stop は destroy をやり直す）。送らなくても、上限（start から 90 分）の alarm が destroy する。alarm の中の destroy が失敗したときは、Cloudflare が 2 s から倍々に 6 回まで（合わせて 126 s）やり直す。6 回とも失敗すると alarm は残らず、自動では止まらない。`POST /api/pipeline/status` と `cd apps/api && pnpm exec wrangler containers instances <APPLICATION_ID>`（`<APPLICATION_ID>` は必須。`pnpm exec wrangler containers list` で調べる）を確かめ、instance が残っていればもう一度 `stop` を送る。
   - **GitHub のビルドと比べるとき（#841）**: `features` に GitHub の run と同じスイッチを入れる（リポジトリ変数 `gh variable list` の値に合わせる）。例: `"features":{"arxiv_html":"on","arxiv_html_max_fetches":40,"crossref_references":"on","dblp_venues":"on","s2_descendant_search":"on"}`。GitHub に合わせるキーはこの 5 つだけ（ほかに影だけのキー `s2_readahead_early`、#1037）、値は `"on"`/`"off"` と 1〜120 の整数（JSON の数）だけ。ほかは 400 `invalid_features`。省くと CLI の既定（off）。
4. `EGRESS_PACER_ENABLED`（Container の S2・arXiv を本番の全体 Pacer に通す）は、両方の slot で `running: false` のときだけ入れる・外す（env は start のときに決まる）。本番の `PACER_ENABLED` が `1` であることが前提。`( cd apps/api && printf 1 | pnpm exec wrangler secret put EGRESS_PACER_ENABLED -c wrangler.pipeline.jsonc --name paperpilot-pipeline )`。

### 状態を見る・止める（kill switch）

0. 結果を見る（#841）: `POST /api/pipeline/status`（本文 `{"slot":"shadow-0"}`）の `exitCode` と `summary`、#845 の `r2`（`bucket`・`prefix` = `shadow/<slot>/<runId>/`・`objects` = R2 に書いたファイルのキー・sha256・バイト数・`manifest`。下の「影の生成を R2 に残し、GitHub のビルドと比べる」）（`nodes`・`edges`・`gate` = `audited`/`unaudited`/`blocked`・`duration` = CLI の実時間 ms・`status` = CLI の結果）。`run.outcome` の意味: `exited` = 終了コード 0、`failed` = 0 以外（`run.exitCode` にその値。`null` は Container の異常）、`stopped`/`timed_out` = 止めた、`unknown` = 見ていないうちに終わり要約も無い。`summary` は Container の包みが終わる直前に Container の中だけの名前 `run-result.paperpilot.internal` へ送り、Worker の `RunResult` が DO に渡す（外への入口は無い、design 56 §4.1 #841）。`running: false` なのに `summary` が null なら、CLI の前で落ちたか送れなかった（ダッシュボードの Container のログに `PAPERPILOT_RUN_SUMMARY` の行があるかを見る）。`wrangler tail` には Container の標準出力は載らない。
1. run を止める: `POST /api/pipeline/stop`、本文 `{"slot":"shadow-0"}`（両方の slot）。200 `{"ok":true,"wasRunning":…}`。**409 `starting`** は start の途中なので、数秒おいてもう一度送る。止めた後 `status` が `running: false` で、`run.outcome` が `stopped`（既に終わっていた run を止めたときは、要約の終了コードで `exited`/`failed`、無ければ `unknown`）。
2. 端点を閉じる: `( cd apps/api && pnpm exec wrangler secret delete PIPELINE_ENABLED -c wrangler.pipeline.jsonc --name paperpilot-pipeline )`（リポジトリの一番上で。確認に `y`）。`status` が 404 に戻ることを確かめる。**閉じると `stop` も 404 になる**ので、1. を先にする。閉じた後に残った Container は 90 分の alarm が止める（alarm はフラグを見ない）。急ぎで止めたいときは、もう一度 `PIPELINE_ENABLED` を入れて 1. をしてから閉じる。
3. 本番の Pacer の kill switch（`paperpilot-themes` の `PACER_ENABLED` を消す）を入れたときは、`EGRESS_PACER_ENABLED=1` の Container の S2・arXiv の要求は 428 で送られない（fail closed）。その run は 1. で止める。
4. 鍵を外へ出さないための最後の手段: `wrangler secret delete EGRESS_S2_API_KEY …`（`EGRESS_OPENALEX_API_KEY` も）。次の start から鍵の置き字が付かない。Worker そのものの削除（`wrangler delete --name paperpilot-pipeline`）は Durable Object の記録も消すので使わない。
5. 止めた後に `curl …paperpilot-themes…/api/health` が今までどおり答えることを確かめ、Issue に止めた時刻と理由を書く。

### 影の生成を R2 に残し、GitHub のビルドと比べる（#845）

run が終わる直前に、Container の包み（`containerRunCli.ts`）が出力の木を Container の中だけの名前 `run-result.paperpilot.internal`（要約と同じ道、`PUT /v1/output/<名前>`）で送り、Worker が非公開の R2 バケット `paperpilot-pipeline-shadow` の `shadow/<slot>/<runId>/` に書きます（公開はしない。公開の URL も r2.dev も無い）。送るのは許可リストの名前だけ: `lineage.json`（書いた系譜）・`result.json`（CLI の `--result-json`）・同じディレクトリの `new-papers.json`・`code-links.json`・`feed.xml`。1 ファイル 8 MiB・1 run 16 MiB まで、sha256 を確かめ、Worker の秘密の値を含むものは 422 で書かない。要約が届いた時に DO が `manifest.json`（ファイルごとのキー・sha256・バイト数、features、要約）を同じ場所に書きます。書き込みは R2 の条件付き put（`If-None-Match: *`）なので上書きは起きない。`runId` は一度だけ: その runId の `shadow/<slot>/<runId>/` に（どちらの slot でも）もう物があるか、slot の記録が同じ runId なら、start が 409 `run_id_used` で断る（#847）。毎回新しい `runId` にする。要約が届いた後のアップロードは 409 `summary_recorded`。`manifest.json` は書き込み中の put を待ってから（最大 60 秒）書き、`files` には保存できた物だけ、待ちきれなかった物は `notStored` に出る。包みは答えの無い PUT（時間切れ）を `container-run: output … timed out; retrying` とログに出して 3 回まで送り直す。

**比べる相手（決定性のため）**: GitHub の側は `pacer-measure.yml` を `container_parity=true` で流す（公開しない・成果物に `lineage.json` と `result.json`）。これで GitHub の build も Container と同じ入力になる: 公開中の `lineage.json` を写さず `--match-published`・`--allow-reaudit` を渡さない（Container には `data/published` が無い）、`data/state/lineage-cache` は `models/` 以外を空に（image に焼いてあるのはモデルだけ）、`data/published/identity-aliases-v1.json` を外す。引数（`--depth 1 --seeds 5 --width 8 --since-year 2018 --llm-strict ambiguous --primary-source openalex`）と証拠のスイッチ（`gh variable list` の値。2026-12-23 は arxiv_html on・crossref on・dblp on、S2 子孫検索は変数なし＝off、arXiv は 40 ページ）を Container の start と揃える。それでもネットワークありの生成は S2 の非決定性（引用の `intents` の順 #778・#810、run ごとの ancestors の揺れ）で一致しないことがある。これは design 56 の受け入れ (2)（参考、一致は求めない）。必須の (1) はオフライン再生のバイト一致で、下の「段階 2 の完了の判定」。

手順（☐ 承認。merge と `pipeline-deploy.yml` の deploy の後）:

1. 両方の slot が `running: false`、`pacer-measure`・`theme-on-demand`・`regen-themes` の run が動いていないことを確かめる（Pacer を分け合うと 429 の待ちが変わる。出力は変わらないはずだが、時間の記録が比べられなくなる）。
2. Container の run（`T` は token の控え、`H` は `Authorization: Bearer …` を書いた chmod 600 のファイル）:
   ```bash
   U=https://paperpilot-pipeline.puuptdbkh082.workers.dev
   RUN=parity-fa-$(date +%Y%m%d%H%M)
   cat > body.json <<JSON
   {"slot":"shadow-0","runId":"$RUN","lane":"background",
    "args":["--theme","Flash Attention","--depth","1","--seeds","5","--width","8","--since-year","2018","--llm-strict","ambiguous","--primary-source","openalex"],
    "features":{"arxiv_html":"on","arxiv_html_max_fetches":40,"crossref_references":"on","dblp_venues":"on","s2_descendant_search":"off"}}
   JSON
   curl -s -X POST "$U/api/pipeline/start" -H @"$H" -H 'content-type: application/json' --data @body.json
   # 30 秒ごとに running: false まで
   curl -s -X POST "$U/api/pipeline/status" -H @"$H" -H 'content-type: application/json' -d '{"slot":"shadow-0"}' | jq '{running, exitCode, summary, r2}'
   ```
   終わったら `r2.prefix` = `shadow/shadow-0/<runId>/`、`r2.objects` にキーと sha256、`r2.manifest` に `manifest.json` のキーが出る。`r2` が null なら #845 より前の版の Worker（deploy を確かめる）。`objects` が空なら Container のログ（ダッシュボード）の `PAPERPILOT_RUN_OUTPUT` の行の `status` を見る（201 以外は書かれていない）。
3. GitHub の run（Container の run が終わってから。続けて 1 本ずつ）:
   ```bash
   gh workflow run pacer-measure.yml --ref develop -f theme=flash-attention -f lane=background \
     -f arxiv_max_fetches=40 -f container_parity=true
   gh run list --workflow pacer-measure.yml -L 1 --json databaseId,status   # id を控えて緑まで待つ
   D=$(mktemp -d); gh run download <id> -n pacer-measure-<id>-1 -D "$D/github"
   ```
4. R2 から落とす（読むだけ。`--remote` を必ず付ける。付けないと手元の模擬の R2 を読む）:
   ```bash
   mkdir -p "$D/container" && cd apps/api
   # ファイルの一覧は status の r2.objects か manifest.json の files（wrangler 4.147 に r2 object list は無い）
   for f in lineage.json result.json manifest.json; do
     pnpm exec wrangler r2 object get "paperpilot-pipeline-shadow/shadow/shadow-0/$RUN/$f" --remote --file "$D/container/$f"
   done
   cd ../..
   ```
5. 比べる:
   ```bash
   pnpm exec tsx apps/pipeline/src/parity/shadowParityCli.ts --container "$D/container" --github "$D/github" --report "$D/parity.json"
   ```
   終了コード: 0 = バイト一致、または `meta.generated_at` だけが違う（横のファイルも一致）。1 = 違う（ノード・辺の集合の差、同じ `src->dst` の関係の変化、強い関係（品質方針の `strong_relations`）の辺の差、両側の公開の段階（publish guard）、`meta` の違うキーを出す）。2 = 入力が読めない。3 = 落としたファイルが `manifest.json` の sha256 と違う、または manifest に載っていない（`lineage.json` は必ず載っていること、`result.json`・横のファイルも落としたなら載っていること。#847）。落とし直す。比べた結果は信じない。
6. 結果（判定・ノード・辺・強い辺の差・両方の時間）を #758 にコメントする。差は「上流の非決定性（同じ run を GitHub で 2 回流しても出る）」か「Container が原因（GitHub どうしでは出ない）」かに分ける。後者だけがバグ。
7. 片付け: R2 の物は消さなくてよい（非公開・小さい）。消すときは `pnpm exec wrangler r2 object delete "paperpilot-pipeline-shadow/<キー>" --remote`。バケットそのものは消さない。

### オフライン再生の受け入れ（#849）

受け入れ (1) を測る手順。同じ snapshot（凍結した API の答え）を GitHub の runner と Container で再生し、出力がバイト一致することを 4 テーマで確かめる。ネットワークの揺れ（#758 の比較の S2 の非決定性）はここでは出ない。

前提: #849 の PR が merge 済み、`pipeline-deploy.yml`（`sync_secrets=false` でよい）で pipeline Worker と image が #849 以降の版になっている（`wrangler deployments list -c wrangler.pipeline.jsonc` の時刻が merge より後）。両方の slot が `running: false`、`theme-on-demand`・`regen-themes`・`pacer-measure` が動いていない。

1. スイッチを入れる（upload のあいだだけ要る）: `cd apps/api && printf 1 | pnpm exec wrangler secret put PIPELINE_ENABLED -c wrangler.pipeline.jsonc`
2. capture と runner の再生と upload（1 テーマずつ、計 20〜40 分。`now` は今日の 0 時 UTC など、`snapshot_id` は新しい名前）:
   ```bash
   gh workflow run snapshot-capture.yml --ref develop -f snapshot_id=acc-20261224 -f now=2026-12-24T00:00:00Z -f upload=true
   gh run list --workflow snapshot-capture.yml -L 1 --json databaseId,status   # 緑まで待つ
   ```
   各テーマのジョブが「runner の再生 = capture」（`--require-identical`）で緑なら runner 側は合格。step summary に「要求の数・archive の sha256・runner の再生の判定・復元の時間・公開中の lineage との比較」の表が出る。artifact `snapshot-capture-<theme>-<run>-1` に `run.json`（Container の start に渡す `args`・`features`・`snapshot` と、capture の `lineage.json` の sha256）・capture と再生の `lineage.json`・報告。snapshot そのもの（API の生の答え）は artifact に入れない。R2 の `snapshots/<theme>/<id>/` にだけある。
   - upload の step が 404 なら `PIPELINE_ENABLED` が off。409 `exists` なら同じ `snapshot_id` が既にある（新しい id で流し直す）。
   - このワークフローは秘密を使うので develop からだけ動く（#851: `--ref` が develop 以外ならジョブは skip）。
   - **upload が終わったら（緑でも赤でも）すぐにスイッチを切る**（#851）: `printf 'y\n' | pnpm exec wrangler secret delete PIPELINE_ENABLED -c wrangler.pipeline.jsonc`、`/status` が 404 になるのを確かめる。Container の再生を続けて流すときは、3. の直前にもう一度 1. で入れる（使うあいだだけ on）。
3. Container で再生（テーマごと。`run.json` の `start_body` の `runId` だけ新しくする。直前に 1. でスイッチを入れる。1 本ずつ）:
   ```bash
   U=https://paperpilot-pipeline.puuptdbkh082.workers.dev
   D=$(mktemp -d); gh run download <run id> -D "$D"
   T=flash-attention; RUN=replay-fa-$(date +%Y%m%d%H%M)
   jq --arg r "$RUN" '.start_body | .runId = $r' "$D/snapshot-capture-$T-<run id>-1/run.json" > body.json
   curl -s -X POST "$U/api/pipeline/start" -H @"$H" -H 'content-type: application/json' --data @body.json
   # 30 秒ごと。running: false で run.outcome が "exited"、summary.restore が復元の ms
   curl -s -X POST "$U/api/pipeline/status" -H @"$H" -H 'content-type: application/json' -d '{"slot":"shadow-0"}' | jq '{running, exitCode, run: {outcome: .run.outcome, endedAt: .run.endedAt, snapshot: .run.snapshot}, summary, r2}'
   ```
   start が 409 `snapshot_missing` なら upload されていない（R2 のキーは `snapshots/<theme>/<id>/snapshot.tar.gz`）。exitCode 2 で `summary.restore` が null なら復元の失敗（sha256 違いなど）。exitCode 2 で `restore` が数なら引数か features が capture と違う（`run.json` の `start_body` をそのまま使う）。exitCode 7 なら snapshot に無い要求（不具合として記録）。
   #860: 再生の後の `summary.embedding_drift` は、Container のモデルで計算し直したベクトルと capture のベクトルのずれ（`max_abs_diff`・`min_cosine`）と、話題の門の判定が変わる論文の数（`gate_changed` / `gate_papers`）。報告だけで、合否には使わない（`warn: true` は 1e-3 / 0.9999 を超えたという印）。`null` は測れなかった（モデルが読めないなど）。runner 側の同じ数は `run.json` の `runner_replay.embedding_drift` と step summary。
4. R2 から落として比べる（上の「影の生成を R2 に残し…」の 4. と同じ落とし方）:
   ```bash
   pnpm exec tsx apps/pipeline/src/parity/shadowParityCli.ts --container "$D/container" \
     --github "$D/snapshot-capture-$T-<run id>-1/capture/lineage.json" --require-identical --report "$D/$T-container.json"
   ```
   0 = `identical`（受け入れ (1) の 1 テーマ分）。1 なら差を #849 にコメントして原因を調べる（Container の CPU で埋め込みの数値が変わった等）。公開中の `lineage.json` との比較は step summary と `parity-published.json`（参考。上流が監査の後に動いているので一致は求めない）。
5. 4 テーマ終わったら必ず: 両方の slot を stop、`printf 'y\n' | pnpm exec wrangler secret delete PIPELINE_ENABLED -c wrangler.pipeline.jsonc`、`/status` が 404、`wrangler containers instances` が 0、本番の `/api/health` が `accepting: true`。
6. 4 テーマの判定・復元の時間（`summary.restore`）・CLI の時間・全体の時間を #758 と #849 にコメントし、下の表を更新する。

### 埋め込みの参照ベクトルを作り直す（#860・#862・#870・#902）

`apps/pipeline/src/lineage/theme/topicEmbeddingReference-v3.json` は、`container-image.yml` の検査（image のモデルで 5 つの決まった文を 1 本ずつ埋め込み、各成分の差 ≤ 1e-3・コサイン ≥ 0.9999 で比べる）の基準。#902 から、q8 の int8 の行列積の計算法ごとに 2 組ある: `x64-vnni`（VNNI・AMX のある CPU。#870 の run 51343338663、Intel Xeon 6975P-C）と `x64-maddubs`（VNNI の無い AVX2 の CPU。飽和する `VPMADDUBSW`。run 51377072864、AMD EPYC 7763）。検査はその runner の `/proc/cpuinfo` の flags で組を選ぶ（CPU の名前ではない。AVX-512 を隠した EPYC 9V74 は `x64-maddubs`）。2 組の差は 3.7e-3 で、同じ組の中は 5e-8。作り直すのは、話題の埋め込みのモデル・revision・dtype・batch の大きさ（`TOPIC_EMBEDDING_BATCH_SIZE`）・`REFERENCE_TEXTS` を変えたとき、onnxruntime を上げたとき、または runner の数値そのものが変わって検査が落ちたときだけ。Mac で `--write` しない（arm64 はどちらの組でもない。検査も「計算法が無い」で落ちる）。許容を広げて通さない（#902: 組の間の差は、論文の文 4,576 本では 0.0123、門の形の判定で約 1 % が入れ替わる）。

1. Issue を立て、ブランチを切る。
2. そのブランチだけの一時ジョブを `container-image.yml` に足す。**両方の組が要るので matrix で 10〜12 本**（#902 の `cpu-isa-probe`。`git log -p` で探せる）。中身: checkout → `./.github/actions/setup-pnpm` → `bakeTopicModelCli.ts "$RUNNER_TEMP/models"` → `REFERENCE_GENERATED_ON="GitHub ubuntu-latest runner, <この run の URL> job <n>"` を env にして `embeddingReferenceCli.ts --write "$RUNNER_TEMP/ref/topicEmbeddingReference-v<N>.json" --model-dir "$RUNNER_TEMP/models"`（1 本の出力はその runner の組だけを持つ）→ `lscpu | grep 'Model name'` と `grep -o -w -E 'avx512_vnni|avx_vnni|amx_int8' /proc/cpuinfo`（CPU 名と組をログに残す）→ `upload-artifact`（名前 `embedding-reference-<n>`）。秘密・ネットワークの外への書き込みは使わない。
3. push して PR を出し、`gh run download <run id> -n embedding-reference-<n>` で `x64-vnni` と `x64-maddubs` の 1 本ずつを落とす（どちらかが出なければ再実行）。2 つの `references` を 1 つのファイルにまとめ（片方を `--fixture <もう片方>` にして `--write` しても同じ）、置き換えて `pnpm exec biome format --write apps/pipeline/src/lineage/theme/topicEmbeddingReference-v<N>.json` で整形する（形が変わる＝ schema を上げるときは新しい番号のファイルにし、古い版は消す）（整形しないと CI の biome で落ちる）。
4. 一時ジョブを消して push する（マージの前に必ず。残すと develop で毎回動く）。同じ PR の `build` ジョブの「Embedding numbers match the runner reference」が新しい基準で緑なこと（同じ組で差 ~5e-8、もう一方の組との差は報告の行に出る）を確かめる。drift set に関わるテストが落ちたら `driftSetCli.ts --write` をやり直す。
5. PR の本文と Issue に、基準を作った run・CPU 名・組と、検査の run・CPU 名・組・差を書く。

### 生成の前の CPU の確かめ（#905）

`theme-on-demand`・`regen-themes`・`theme-feeds` は、checkout の直後に `./.github/actions/cpu-gate` で runner の int8 の計算法を確かめる。`x64-vnni` でなければ「Stop on a drift-side CPU (#905)」で止まり（注釈 `cpu-drift-side (#905)`）、同じ run の `cpu-retry` が同じ入力で workflow を dispatch し直す（`cpu_attempt` が 1 増える。最大 4 回）。

- 赤い run に `cpu-drift-side (#905)` があり、`cpu-retry` が緑なら、想定どおり。続きは次の run（同じ run 名）を見る。何もしなくてよい。
- **ずれる側で止まった run は、再実行（Re-run）しない。** 同じ run の再実行は、同じ入力でもう一度 runner を引き直すだけで、`cpu-retry` が出した次の run と二重になる（regen-themes と regen-retry の同じ並びの枠で順番待ちになるだけで、無駄に 1 本増える）。必ず「同じ run 名で一番新しい run」を追う。止まった run は上書きされず残るので、赤いままでよい。誤って再実行しても、前の回の `cpu-retry` が成功していれば、生成の job は `cpu-rerun-guard (#957)` の注釈を出して生成の前に失敗で止まる（二重には作らない。`.github/actions/cpu-rerun-guard`）。前の回の job 一覧を読めないときも止まる。次の run が失敗していて作り直したいときは、再実行ではなく dispatch し直す。止まらない例外は 2 つ: この仕組みが入る前（#957 より前）に作られた run と、`cpu-retry` が dispatch したあとに取り消し・失敗で終わった run。だから再実行しない決まりは変わらない。
- `cpu-retry` が `::warning::cpu-retry (#905): dispatched ... did not see the new run in 60 s` を出したら、dispatch は通っているが 60 秒では新しい run が一覧に出なかった。Actions の一覧に同じ名前でより新しい run があるかを見る。無ければ手で dispatch し直す。
- 待ち時間: 止まるのは生成の前（数秒）だが、1 回引き直すごとに runner の起動と順番待ち（数十秒〜）がかかる。最大 4 回で、ふつうは数分。ページの待ち受け（`POLL_TIMEOUT_MINUTES` = 50 分、`apps/web/lib/themes-request.ts`）には十分収まるが、引き直しは run の入れ替えなので、Worker は「同じ request id の一番新しい run」を追う（途中で止まった run を失敗と見ない）。50 分に近づくほど混んでいるときは、先に順番待ちの長さを疑う。
- `cpu-retry` も赤（「giving up」）なら、4 回ともずれる側に当たった。何も公開していない。時間を置いて dispatch し直す。続くなら runner の CPU の割合が変わった可能性があるので、`cpu_gate` の段のログ（CPU 名と計算法）を数件集める。
- 急いで生成を通す必要があり、ずれる側の runner でもよいと判断したときだけ、repo variable `CPU_GATE_MODE` を `off` にする（`gh variable set CPU_GATE_MODE -b off -R taichiiiiiiii/automatic-paper-search`。報告だけになり、境目の判定が約 1 % 変わりうる）。戻すときは `gh variable delete CPU_GATE_MODE`。
- 手元（Mac）の生成と Container は止めない。
- 未決: 過去の違う側の値がベクトルのキャッシュに混ざっている件は #946、Container 側の起動時チェックは #947。

### 段階 2 の完了の判定（design 56 §4.1 の受け入れ）

「道具ができた」では完了にしない。次がすべて**測れて**記録されたときだけ完了:

| 受け入れ | 何で測る | 今（2026-12-23） |
|---|---|---|
| (1) 必須: 凍結した snapshot（`PAPERPILOT_OFFLINE_CAPTURE` で取ったもの）からのオフライン再生で、GitHub の runner と Container の出力がバイト一致。監査済み 4 テーマの公開中の `lineage.json` との比較は参考（#858） | 上の「オフライン再生の受け入れ（#849）」: 同じ tar を runner と Container で再生し、`shadowParityCli.ts --require-identical` で `identical`（`--now` で時計を固定するので `generated_at` も一致）。4 テーマぶん。公開中の `lineage.json` との比較は参考（上流が動いているので一致しない） | **済み（2026-12-23）**: snapshot `acc3-20261223`（run 51176571244）で 4/4 テーマとも runner・Container が `identical`。公開中の版とは 4/4 とも違う（参考。段階は 4/4 とも `blocked`）。#857 の後の再生は capture の埋め込みのベクトルを使うので、Container の CPU での埋め込みの数値は別に確かめる（design 56 §4.1 の #858 の注） |
| (2) ネットワークありの生成は参考 | 上の手順 1〜6（一致は求めない。差を分類して記録） | 影の run 2 本は数だけ（15/51 対 14/46）。この PR の後に比較 CLI で中身を記録する |
| (3) 段ごとの時間（cold start・復元・生成） | `status` の `run.startedAt`・`run.endedAt`・`summary.duration`（CLI の実時間）・`summary.restore`（snapshot の取得＋確認＋展開、#849）、start の応答までの時間 | 2 本目: 全体 219 s・CLI 195 s。復元は 4 テーマで 439〜610 ms、再生の CLI は 73〜309 s（#849 のコメント）。#849 から `run.endedAt`・`outcome` は `/status`・要約・アラームのどれでも埋まる（前は monitor が失われると空のまま） |
| (4) Container の環境と image に秘密が無い | `container-image.yml` の検査、`pipeline.test.ts`（置き字だけ）、#845 の R2 に秘密の値を書かない検査 | テストで済み |
| (5) outbound の検査（許可リスト外・`http:`・Host の偽装・鍵つき 3xx の拒否） | `apps/api/src/egress/` のテスト | テストで済み |

(1) が `identical` になり、(2)・(3) が 1 本以上記録され、(4)・(5) のテストが緑なら、#758 に「段階 2 完了」と書いて design 56 §4.1 の表を更新する。

**判定（2026-12-23、#858）: 段階 2 は完了**。(1) 4/4 `identical`、(2)・(3) 記録済み、(4)・(5) テスト緑。

### ゲートのある影の run と影の版（#884・#890）

- **Container の大きさ（#1036）**: start の本文の `instance` を省くと **`standard-3`**（2 vCPU・8 GiB・16 GB）。`"instance":"standard-1"` を入れれば 1/2 vCPU・4 GiB・8 GB、`"standard-4"` なら 4 vCPU・12 GiB・20 GB（#1150）。`"2cpu-4gib"`・`"4cpu-4gib"` は vCPU とディスクが `standard-3`・`standard-4` と同じで、メモリが 4 GiB（#1187）。自動の経路（`RoutedRuns`）は A が `2cpu-4gib`、V が `4cpu-4gib` に固定。`/status` の `run.instance` は**頼んだ大きさ**で、本文が名指しした run にだけ出る（省いた run は出ない = そのときの既定）。起動できずに終わった run は `/status` では理由なしの `failed`（`exitCode` null）だが、Worker のログに `container ended without an exit code: <理由>`（最大 200 文字）が出る。
- **image の記録の revision（#1036）**: `pipeline-deploy.yml` は deploy する commit の sha（40 桁の 16 進以外は止める）を wrangler の `build_vars` で Dockerfile の `GIT_SHA` に渡す。image の記録（`/app/.paperpilot-image-code.json`）の `revision` はその sha になり（今までは `unknown`）、`gate_code_record` の digest は **commit ごとに変わる**（記録に revision が入るため）。`code_drift` の判定はファイルの sha256 だけを見て revision を見ないので、判定は変わらない。配った直後は、`/status` の `imageCode` と開始時の `PAPERPILOT_RUN_IMAGE_CODE` 行の `revision` が配った commit かを確かめる。

start の本文に `"gate":{"tip":"<T>","tree":"<git rev-parse T^{tree}>"}` を付けると、Container は書いたテーマを T の上でゲートに通し（#884）、判定が `pass` なら影のバケットに版を書く（#890）: `objects/sha256/<sha256>`（判定の木の配るファイル）と `releases/shadow/<時刻>-<版 ID>.json`（目録）。指し先・Publisher DO・ref・公開には触れない。G1〜G10 を全部流すには、監査していないテーマで回す（監査済みテーマは G3 で落ちて版を書かない）。

1. 上の手順 1 と同じ確認。T は develop の先端（`git fetch && git rev-parse origin/develop`）、tree は `git rev-parse origin/develop^{tree}`。runId は毎回新しく。
2. 本文の例（監査していない `speculative-decoding`）。**引数は公開中の版の `meta.depth` に合わせる**（#892）: Container の CLI は公開中の版を読まない（`--match-published` は効かない）ので、depth 2 で公開中のテーマを depth 1 の quick の引数（`--depth 1 --seeds 5 --width 8`）で作ると、ノードが公開中の半分未満になり G3 の publish guard（縮小の拒否、`MIN_KEPT_NODE_SHARE` 0.5）で `fail`、版は書かれない（2026-12-23 の `gate-sd-202612231232`: 19 ノード / 114 辺 対 公開中 41 / 227）。`speculative-decoding` は depth 2 なので theme-on-demand の expand の段の引数 `--depth 2 --seeds 10 --width 12` を使う。depth 1 で公開中の監査していないテーマ（`semantic-segmentation`、36 / 215）なら下の quick の引数のままでよい:
   ```bash
   RUN=gate-sd-$(date +%Y%m%d%H%M); T=$(git rev-parse origin/develop); TREE=$(git rev-parse "$T^{tree}")
   jq -n --arg r "$RUN" --arg t "$T" --arg tr "$TREE" '{slot:"shadow-0",runId:$r,lane:"background",
     args:["--theme","Speculative Decoding","--depth","2","--seeds","10","--width","12","--since-year","2018","--llm-strict","ambiguous","--primary-source","openalex"],
     features:{arxiv_html:"on",arxiv_html_max_fetches:40,crossref_references:"on",dblp_venues:"on",s2_descendant_search:"off"},
     gate:{tip:$t,tree:$tr}}' > body.json
   ```
3. 終わったら `/status` を見る: `summary.gate_verdict` が `verdict: "pass"`・`failures: 0`・`tree`・`files_sha256` と、#889 の `tarball_bytes`・`unpacked_bytes`・`fetch_ms`・`restore_ms`・`gate_ms`（どれも数）。`release` が `state: "written"`・`key: "releases/shadow/<startedAt の時刻>-v-…json"`・`objects`（2026-12-23 の P は 67 ファイル。同じ中身が前の run で書かれていれば `existed` に数える）・`files_sha256` = `gate_verdict.files_sha256`。`fail`・`error` なら `release.state: "skipped"`（`gate_not_pass`）で目録は無い。`skipped` の理由が `objects_missing` なら Container のログの `PAPERPILOT_RUN_RELEASE` の `stored` を見る。（#947）theme build の run は `run.int8Kernel` も見る。Container が起動の時に報告した int8 の計算方式で、`x64-vnni` でなければ（`x64-maddubs`・`unknown`・報告なし）`release.state: "skipped"`（`int8_kernel_not_vnni`・`int8_kernel_unknown`・`int8_kernel_unrecorded`）で目録は無い。これは失敗ではなく、埋め込みを公開できない機械だったという意味（判定の約 1 % が入れ替わる、#902）。`shadow-build` も目録の `int8_kernel` が `x64-vnni` でない release（#947 より前の目録を含む）を、何も書く前に同じ名前の理由で断る。ingest と replay の run は埋め込みを計算しないので止めない。
4. 目録を落として確かめる（読むだけ）:
   ```bash
   cd apps/api && pnpm exec wrangler r2 object get "paperpilot-pipeline-shadow/<release.key>" --remote --file /tmp/release.json && cd ../..
   pnpm exec tsx -e 'import {readFileSync} from "node:fs"; import {parseManifest} from "./apps/pipeline/src/release/version/manifest.ts"; console.log(parseManifest(readFileSync("/tmp/release.json")))'
   ```
   `ok: true`、`data_commit` = `base_tip` = T、`files` のパスと sha256 が R2 の `shadow/shadow-0/<runId>/gate.json` の `files` と同じ。object は `objects/sha256/<sha256>` で `wrangler r2 object get` できる。
5. 後片付けは上と同じ（`PIPELINE_ENABLED` を消す、`/status` が 404、Container 0 台、本番の `/api/health` が `accepting:true`）。影のバケットの `objects/`・`releases/` は追記だけで消さない（版の記録）。

### arXiv のページを横で読む（#1206）: 戻し方と測り方

家系図をたどる処理は、arXiv のページを待たずに先へ進む（設計 54 §3.12）。既定で on。できる家系図は、同じ答えなら on と off で同じ（例外は §3.12 の表の「使わなかった先読みが断られた時」だけ）。**関門のコードの組（drift set）が変わるので、merge の後に `pipeline-deploy.yml` が要る。** それまで Container は前の image のまま動く。

**前の動きに戻す**（☐ 承認。image は作り直さない。次に始まる run から効く）:

- **切り替えは、動いている Container が 0 台で、開いている依頼が無い時だけ。切り替えた直後の最初の run は数えない。** secret を入れる・消すと Worker の版が増え、Durable Object が作り直されるので、動いている run が壊れることがある（設計 57）。両方の slot が `running: false` であることを先に見る。消して on に戻す時も同じ。
- Container: `cd apps/api && printf %s off | pnpm exec wrangler secret put PIPELINE_ARXIV_BACKGROUND -c wrangler.pipeline.jsonc --name paperpilot-pipeline`。もう一度 on にするのは `pnpm exec wrangler secret delete PIPELINE_ARXIV_BACKGROUND -c wrangler.pipeline.jsonc --name paperpilot-pipeline`。ちょうど `off` の時だけ効く。deploy では変わらない。
- GitHub: `gh variable set PAPERPILOT_ARXIV_BACKGROUND --body off`。戻すのは `gh variable delete PAPERPILOT_ARXIV_BACKGROUND`。
- 確かめ方: on の run のログには `arxiv html background: pairs=… waited=… replaced=… walk_blocked_s=…` の 1 行があり、`timing.cli.phases_ms` に `arxiv_wait` がある。off なら両方とも無い。

**merge の後の順番**（☐ 承認）: ほかの merge を止める → merge → 動いている Container が 0 台で開いている依頼が無い時に `pipeline-deploy.yml` → image が develop と合っていることと、secret `PIPELINE_ARXIV_BACKGROUND` が無いことを確かめる → 下の練習。新しいテーマの受付は止めたままにする。

**測り方**（☐ 承認。deploy の後。公開しない練習で、1 分野ずつ、同時に 1 本だけ）: Neural Architecture Search → Meta-Learning → Image Super-Resolution。前の記録がある 3 分野で、縮みが大きい・中くらい・ほとんど無い見込みの順。

1. すぐ下の「早めの S2 先読みの A/B（#1037）」と同じ形の body で、`--theme` を替え、`features` から `s2_readahead_early` を外す。deploy の直後と、切り替えるたびに、その後の最初の run は数えない。
2. 1 分野につき off と on を交互に 2 組以上。1 本ずつでは安全かどうかしか分からず、速さは決められない。off は上の secret で、上の条件を守って切り替える（本番の run にも効く）。終わったら必ず消す。
3. 比べるもの（S2 の 429 の回り方で 1 本ごとに数十秒ゆれるので、1 組では決めない）:
   - on の run に、ログの `arxiv html background:` の行（`pairs`・`waited`・`replaced`）と `phases_ms.arxiv_wait` がある。
   - `arxiv_pages` とページの一覧（結果の `arxiv_requests`）を off の run と比べる。`sent_ms` の間隔が全部 15 秒以上。
   - 点・辺・強い関係とその引用文の違いを、off どうしの違いと比べる。
   - たどり終わった時刻（`phases_ms` の `seeds` から `cross_node` までと `arxiv_wait` の合計）、`arxiv_blocked_ms`、`s2_walk_ms`、`s2_429`、`s2_backoff_429_ms`、`summary.duration`。
   - V の準備が終わった時刻から A の終わりまでの余り（A が早くなる分、減る）。`oom_kills` が 0。
4. 止める決まり:
   - **すぐ off にする**（新しい run を始めず、動いている run を止めるか終わるのを待ち、上の条件がそろってから切り替える）: 間隔が 15 秒を切る。同じページを 2 回送る。使ったページが 10 を超える。断られた後に arXiv に送る。ページの答えが同じなのに、off の run にある強い関係が on で消える。
   - **止めて調べる**: A が失敗する、時間切れになる。V が A の出したものを不合格にする。
   - **off にして #1206 に書く**: 組ごとの差の中央値が 10 秒未満。同じ分野が何度も遅くなる。
   - **その日の練習をやめる**: arXiv が 429 か 403 を返した。やり直さない。
   - **例外**: 先読みが断られた run（ログの `arxiv html: prefetch of … answered …`、または `arxiv_requests` で `why` が `prefetch`、`status` が 429・403・5xx のもの）を含む組は、`arxiv_pages` が増えたことや遅くなったことを理由に off にしない。10 ページの中で、前より多く読み、時間が延びることがある（設計 54 §3.12）。この組は速さの中央値にも入れない。間隔・2 回送り・上限・断られた後に送らないことの決まりは、この組にも当てはまる。
5. 途中の版（S5）の判断には、on の run の `phases_ms.arxiv_wait` を使う。途中の版が完成より早く出せるのは、この長さまで。今までの目安は「中央値で 40 秒以上縮むなら進める」。

### 早めの S2 先読みの A/B（#1037）

descendants の組を最初から S2 の先読みに渡すスイッチ `PAPERPILOT_S2_READAHEAD_EARLY_DESCENDANTS`（既定 off）を、影の run だけで on にして時間を比べる。先読みは答えをためるだけなので、同じ答えなら出力は on/off で同じ（`s2ReadAheadEarly1037.test.ts`）。offline の再生（snapshot）では CLI が必ず off にする。

- **on にする道**: start の本文の `features` に `"s2_readahead_early":"on"`（影だけのキー。`PIPELINE_SHADOW_ONLY_FEATURES`）。GitHub の workflow はこの env もキーも持たない（テストで固定）ので、本番の theme-on-demand・regen-themes は off のまま。
- **前提**: この PR の merge の後に `pipeline-deploy.yml` で Worker と image の両方を新しくする。古い Worker は未知の feature を 400 `invalid_features` で断る（on にできないだけ）。古い Worker は `timing.cli` の新しい欄を読み捨てる（要約そのものは受ける）。古い image は新しい欄を送らない。
- **新しい `timing.cli` の欄**: `arxiv_last_request_ms`（最後の arXiv の要求を送った時刻。build の始まりから、`phases_ms` と同じ起点）、`s2_readahead_used`（当たり）・`s2_readahead_missed`（walk が先に着いて自分で取った）・`s2_readahead_unused`（取ったが使われなかった）・`s2_readahead_extra`（使われなかった答えの要求数 = 先読みが S2 に足した要求）・`s2_readahead_early_used`（早めに渡した分の当たり）。要約が 2 KiB を超えるときは、包みがまずこの 6 つを外して送る。

手順（☐ 承認。merge と deploy の後、上の「有効にする」の後で）:

1. 両方の slot が `running: false`、`pacer-measure`・`theme-on-demand`・`regen-themes` の run が動いていないことを確かめる。deploy の直後の最初の start は数えない（起動が 13〜18 s 長い）。
2. 同じ slot・同じ分野・同じ引数で A（off）と B（on）を交互に 3 組以上（A B A B A B）。gate は付けない（CLI の時間だけを比べる。gate の G1–G10 は ±20 s ゆれる）。新しい分野の形（theme-on-demand の quick と同じ）:
   ```bash
   RUN=ra1037-$1-$(date +%Y%m%d%H%M%S)   # $1 = a または b
   EARLY=$([ "$1" = b ] && echo '"s2_readahead_early":"on",' || echo '')
   cat > body.json <<JSON
   {"slot":"shadow-0","runId":"$RUN","lane":"quick",
    "args":["--theme","Prompt Tuning","--depth","1","--seeds","5","--width","8","--since-year","2018","--llm-strict","ambiguous","--primary-source","openalex","--auto-expand","--defer-sparse-expansion","--match-published"],
    "features":{${EARLY}"arxiv_html":"on","arxiv_html_max_fetches":10,"crossref_references":"on","dblp_venues":"on","s2_descendant_search":"off"}}
   JSON
   curl -s -X POST "$U/api/pipeline/start" -H @"$H" -H 'content-type: application/json' --data @body.json
   ```
3. 終わるたびに `/status` の JSON を全部保存する（次の start で上書きされる）。比べる数: `summary.duration`（CLI の壁時計）、`duration − timing.cli.arxiv_last_request_ms`（最後の arXiv のページの後に残る時間。#1037 の見積もりの的）、`phases_ms.descendants`、`s2_429`、`s2_readahead_early_used`、`s2_readahead_extra`。B の `s2_readahead_extra` が A より増えた分が、早めの先読みが S2 に足した要求。
4. 判定: 組ごとの差の中央値で見る（S2 の 429 の回り方で 1 本ごとに数十秒ゆれる。1 組では決めない）。`nodes`/`edges` と `lineage.json` は A どうしでも S2 の答えのゆれで変わりうるので、違いは `shadowParityCli.ts` で A/A と同じ種類かを見る。
5. 後片付けは上と同じ（両方の slot を stop、`PIPELINE_ENABLED` を消す、`/status` が 404、Container 0 台、本番の `/api/health` が `accepting:true`）。結果は #1037 に日本語で書く。既定を on にするかは、その数を見てから別の PR で決める。

## 運用: 段階 3 の Publisher DO のロールバックの結びつき（#884・#886）

Publisher DO は `PUBLISHER_ENABLED=1`（2026-12-26）で有効になっている。有効な間の手順。

- `clear_rollback_hold` は、確かめた先端 `reverted_tip` を channel の次の作り直しの先端に結びつける（channel ごとに 1 つ）。結びつきがある間、ほかの先端から作った版は 409 `tip_not_reverted_tip` で拒まれ、先端ごとに 1 回 `reverted_tip_unbound` で知らせる。
- **develop が先に進んで結びつきが立ったままのとき**: 今の develop の先端の配るパスが Vp と同じバイトかを確かめ、結びつきが名指す `rollback_id`（知らせの本文、または `state` の `reverted_tips[<channel>].rollback_id`）と新しい `reverted_tip` で `clear_rollback_hold` をもう一度呼ぶ（`reverted_tip_rebound` が出れば結び直しは済み）。その channel のどのロールバックの記録が悪いと名指した commit でも 409 `reverted_tip_is_bad_commit` で拒まれる。
- **結びつきがある間に新しいロールバックを始めたとき**: 結びつきは消え、`reverted_tip_dropped` で知らせる。古い `rollback_id` での結び直しは何も変えず、新しいロールバックの段階で答えが変わる: その仕事が動いている間は 409 `rollback_running` か `rollback_pending`、新しいロールバックが stuck で hold が立っている間は 409 `hold_of_another_rollback`（本文の `hold_rollback_id` が新しい方）、その hold が無くなった後でだけ 409 `no_rollback_hold`。新しいロールバックの hold の手順（stuck なら確かめた先端で `clear_rollback_hold`、held なら人の PR の後で `retry_rollback`）に従う。
- 保存済みの結びつきの先端が悪い commit になっていても（#886 の前に保存した状態など）、今は登録や結び直しのときに 409 で分かるだけ。alarm の tick でそれを消して知らせる修復は任意の後続（design 57 §12 の #886 の再レビューの直し (7)）。
- Container のゲート（#884）のコマンドは別のプロセスグループで起こし、時間切れで `kill(-pid)` するが、T のコードが `setsid()` や二重 fork で抜けると届かない。これは時間の上限で、判定を守るものではない。PID namespace か cgroup で閉じ込めるまで Container の判定を DO に渡さない（design 57 §12 PR8c (7) (b)）。
- これから作る runner は `claim` の `reverted_tip` を守る（null でなければその先端から作る。作れなければ版を登録せずに `retry` で返す）。design 57 §12 の #886 の再レビューの直し (6)。

## 運用: 段階 3 の Publisher の毎日の検査（#958）

`PUBLISHER_ENABLED=1`（2026-12-26）なので毎日 00:30 UTC に動いている。見え方と手順。

- **いつ・何を**: Worker の毎日の Cron（watchdog と同じ 00:30 UTC）が、`PUBLISHER_ENABLED` が `1` のときだけ、App の `contents: read` だけの token（仕事の後に取り消す）で develop と `cf/shadow` を前回の先端から読む。App の commit（author か committer が `paperpilot-publisher-taichiiiiiiii[bot]`）が台帳に無い・配るパス（P）の外を変えた・mode が 100644 でない・`handback` の例外の外、`cf/shadow` が前日の先端を含まない（force-push）・消えた、develop が前回の先端を含まない、取りやめた版の commit が後から ref に載った、などを見る。GitHub には何も書かない。
- **前回の先端**: Publisher DO の行 `daily:check` に保存する（読むのは DO の中だけの操作で、`/api/publisher/:op` からは呼べない。Workflow の token で先端を進めて範囲を飛ばせないように）。最初の回は develop の今の先端から始め、`cf/shadow` の線は全部読む。最初の回より前の develop の App の commit は見ない（develop は ruleset で守られ、`PUBLISHER_ENABLED` は最初の影の commit より前に入れる）。
- **知らせの送り先**: watchdog と同じ `alert.yml` の `watchdog` issue 1 つ（同じ知らせの組は送り直さない、7 日ごとの再通知）。本文の行は「【Publisher の毎日の検査】」で始まる。
- **本番に公開する仕事の知らせ（#1067、prod を開いた後だけ）**: `prod_request_failed`（公開の依頼が失敗で終わった。1 依頼に 1 回、key は `publisher-daily:prod_request_failed:-:<依頼の id>`。後から公開されても消えないので、動く前に DO の `alerts` の `request_published_after_failure` を見る）、`prod_commit_superseded`（commit は develop に載ったが、修復が公開済みにするのを断った）、`ref_before_manifest`（目録の記録より先に develop に載った）と、`abandoned_commit_on_ref`（捨てた版の commit が後から develop に載った。作り直しが要る。作り直しの仕事はまだ無い）と `prod_commit_unresolved`（commit が develop に載ったか 45 分たっても確かめられていない）も、同じ Issue に 1 回ずつ出る。後者は DO の `alerts` には 6 時間ごとに残るが、Issue には繰り返し書かない。`prod_commit_unresolved` は後で片付いても自動では閉じない。**ack の前に、同じ依頼の本文をもう一度送って版の行方を決める**（下の「最初の本番の公開」の手順 6）。送れないときだけ、key の commit が develop の履歴にあるか（`gh api repos/taichiiiiiiii/automatic-paper-search/compare/<sha>...develop` の `status` が `ahead` か `identical`）を確かめてから ack する。
- **知らせは消えない**: commit ごとの知らせは DO の行 `dfind:<key>` に残り、次の日に読む範囲が進んでも出続ける（勝手に「解消」と言わない）。開いている key は `GET /api/publisher/state` の `daily_check.open_findings`。
- **閉じる（ack）**: 確かめた後でオペレーターが閉じる: `POST /api/publisher/ack_daily_findings`（Bearer `PUBLISHER_TOKEN`、本文 `{"keys": ["publisher-daily:…"], "reason": "確かめた内容"}`）。`reason` は必須（空・空白だけは 400 `reason_required`）。閉じた記録は DO の `alerts`（kind `daily_findings_acked`: 理由・key・時刻）に残り、さらに知らせ `publisher-daily:findings_acked:-:-`（「N 件を確認済みにして閉じた」）が 1 つ開く。この知らせは 1 つの key で、2 回目以降の ack は上書きする（重複して増えない）。見たら同じ手順でこの key も閉じる（これを閉じても新しい知らせは出ない）。
- **知らせが多いとき**: 1 回の検査の知らせが 200 件を超えると、先頭の 199 件と `publisher-daily:findings_truncated:-:-`（総数つき）だけを DO に送る（先端は進む。残りは commit を直接確かめる）。形が合わない知らせは捨てて数え、`publisher-daily:findings_invalid:-:-` で知らせる（run は拒まない）。パスが 900 文字を超えると key は先頭 900 文字 + `…` + 全体の 8 桁の hash。DO に開いている知らせが 200 件を超えると、古いものから外して `findings_dropped` で知らせる。この数は「今回外した件数」で、`findings_dropped` 自身は数えず、すでにあるときは余分に外さない（行は常に 200 以下）。
- **`PUBLISHER_ENABLED` を外したとき**: watchdog の issue は閉じる（その run は DO の知らせを問題に出さない）。ただし知らせは DO に残るので、もう一度 `1` にすると再び出る。残す必要がなければ先に ack する。
- **先端が進まないとき（`too_many_commits`・`walk_incomplete` が毎日出る）**: 人が commit を確かめた後で、先端を手で動かす: `POST /api/publisher/reset_daily_anchor`（Bearer、本文 `{"tips": {"develop": "<40 桁の sha>", "shadow": "<40 桁の sha か null>"}, "reason": "…"}`）。DO は形（40 桁の 16 進）と `reason` だけを確かめる（GitHub は見ない）ので、**先に** `gh api repos/taichiiiiiiii/automatic-paper-search/commits/<sha>` で存在を、`compare` で今の ref の先端が祖先であることを確かめる。新しい先端より前の commit は以後検査されない（飛ばした範囲は人が見た前提）。記録は DO の `alerts`（kind `daily_anchor_reset`: 前の先端 → 新しい先端・理由）。失敗の連続数も 0 に戻る。**止まった先端のときだけ使う**: 先端を動かす ref に開いている `walk_incomplete` があるか、失敗が 2 回以上続いているときだけ通り、それ以外は 409 `reset_not_needed`。通ると `publisher-daily:anchor_reset:<新しい develop>:-` の知らせが watchdog の issue に出る（飛ばした範囲は確かめていない、と書かれる）。この知らせと、`ack_daily_findings` の後の `findings_acked` の知らせは、毎日の検査が 1 回報告するまで閉じられない（409 `not_yet_reported`）。`cf/shadow` の先端がある状態で `shadow: null` にはできない（400）。
- **検査が回らなかったとき**（GitHub の 5xx、token の拒み）: 先端は進めず、2 日続いたら `check_failed` で知らせる（理由は `github_502` のような短い符号だけ）。App の設定が足りないときは `app_config`（変数の名前だけ）。

## 運用: 段階 3 の theme-build の影（#961、PR8e-3a）

`PUBLISHER_ENABLED=1`（2026-12-26 10:25:46Z）なので `/api/publisher-jobs/*` は Bearer で応答する（外してあれば 404）。Container のゲートが `pass` で影のバケットに書いた版を、Publisher DO を通して `cf/shadow` に commit する手順。develop・本番の指し先・公開には触れない。2026-12-26 に 1 回通った（下の「訓練の記録」）。

**前提（1 回だけ、オーナー）**

1. この PR のマージ後、Workers Builds の deploy が済んだこと: `cd apps/api && perl -e 'alarm 60; exec @ARGV or exit 127' pnpm exec wrangler deployments list` の最新が `gh pr view <PR> --json mergedAt` より後で、その後の PR が `apps/api` を変えていないこと。
2. **Preview Builds が off**: ダッシュボードの Workers & Pages → `paperpilot-themes` → Settings → Build で「Enable non-production branch builds（Preview Builds）」が off（`cf/shadow` への push で Cloudflare の build が始まらないこと。ダッシュボードだけの設定、design 57 §5.6）。Pages のプロジェクト `paperpilot` は Actions からの直接アップロードなので、Git の枝の build は無いことも同じ画面で確かめる。
3. App `paperpilot-publisher-taichiiiiiiii` がこのリポジトリにだけインストールされ（installation 197390234）、権限が `contents: write`・`metadata: read` だけであること。App ID 6393265 と installation ID は `wrangler.jsonc` の `vars` にある（登録は要らない）。
4. **秘密鍵**（鍵は表示しない、変換した鍵をファイルに残さない）: `cd apps/api && openssl pkcs8 -topk8 -nocrypt -in <鍵の PEM> | pnpm exec wrangler secret put GITHUB_APP_PRIVATE_KEY`。
5. **`PUBLISHER_TOKEN`**（Bearer。まだ無ければ）: `umask 077; openssl rand -hex 32 > <手元の chmod 600 のファイル>` → `pnpm exec wrangler secret put PUBLISHER_TOKEN < <そのファイル>`。Bearer のヘッダーは `printf 'Authorization: Bearer %s\n' "$(cat <そのファイル>)" > <ヘッダーのファイル>`（chmod 600）にして `curl -H @<ヘッダーのファイル>` で渡す（コマンドの行に値を出さない）。取り込み端点のトークン（D-56-16、90 日ごと・新旧 2 本）は下の「運用: 段階 3 の取り込みの影（#964）」。
6. 確かめ: `pnpm exec wrangler secret list` に `GITHUB_APP_PRIVATE_KEY`・`PUBLISHER_TOKEN` の名前が出る（値は出ない）。

**1 回の影の実行**

1. pipeline の gated の影の run を回す（上の gated の影の run（#884・#890）の手順、start の本文に `"gate":{"tip":"<T>","tree":"<T の tree>"}`。T は develop の commit。監査していないテーマで回す）。`/status` の `release.state` が `written` になり、`release.key`（`releases/shadow/…json`）が出るまで待つ。終わったら `PIPELINE_ENABLED` を消す（今までどおり）。
2. `printf 1 | pnpm exec wrangler secret put PUBLISHER_ENABLED`（既に `1` なら不要。`GET /api/publisher/state` が 404 のときだけ入れる）。
3. `curl -sS --max-time 300 -X POST -H @<ヘッダーのファイル> -H 'content-type: application/json' https://paperpilot-themes.puuptdbkh082.workers.dev/api/publisher-jobs/shadow-build -d '{"slot":"shadow-0","run_id":"<runId>","manifest_key":"<release.key>"}'`。
   仕事は呼び出しの中で走る（GitHub と R2 の数十回の呼び出し、乗せ直しの待ちを含めて最大 1〜2 分）。**途中で止めない**（Ctrl-C や短い `--max-time` で切ると、Worker の側で仕事が途中で終わり、lease の期限まで item が残る。そのときは数分待って同じ呼び出しをもう一度。答えの `request_id` でどの run の仕事だったかがわかる、#963）。
4. 答え: `{"ok":true,"state":"flipped","version_id":…,"commit_sha":…,"themes":[…],"request_id":"shadow-run-<runId>"}`。前の run の item が先に処理されたときは、`request_id` がその run になる（もう一度呼ぶと今の run の番）。`release_too_large`（P が 256 ファイルを超えた。列に入れていない、#963 の 7）。拒まれたら `error` を見る: `verdict_*`・`manifest_*`・`object_*`（版と判定が合わない。何も書いていない）、`tip_not_on_develop`（T が develop に無い。何も書いていない）、`gate_tree_mismatch`（X の木が判定の木と違う。ref は書いていない）、`github_5xx`（列に戻った。少し待って同じ呼び出しで再開する）、`request_already_failed`（その run ID は使い直さない。新しい run で）。
5. 確かめ: `git ls-remote origin refs/heads/cf/shadow` が `commit_sha`、`git ls-remote origin refs/heads/develop` が変わっていない、`GET /api/publisher/state` の `pointer.shadow.version_id` が `version_id`、Workers Builds に `cf/shadow` の build が無い。翌日の毎日の検査（#958）で `cf/shadow` の App の commit が台帳にあり、知らせが出ないこと。
6. **止めるとき**（2026-12-26 からは入れっぱなし。外すときだけ）: `yes | pnpm exec wrangler secret delete PUBLISHER_ENABLED` → `/api/publisher-jobs/shadow-build` が 404、`/api/health` が受け付け中であることを確かめる。鍵を外すなら `wrangler secret delete GITHUB_APP_PRIVATE_KEY`（以後 token を作れない）。DO の 5 分ごとの alarm は止まらない（design 57 §12 PR4 (10)）。
7. **`cf/shadow` は公開リポジトリの枝**: 配られない（Pages にも Worker にも出ない）が、GitHub 上では誰でも読める（`https://github.com/taichiiiiiiii/automatic-paper-search/tree/cf/shadow`）。中身は develop にすでにある公開データと同じ種類のものだけ（P のファイル）で、秘密は入らない。

**訓練の記録（2026-12-26 の段階 3 の訓練）**

- 10:25:46Z に `PUBLISHER_ENABLED=1`。theme-build の影（上の手順 1〜5）: 版 `v-20261226T103851Z-3961ea`（テーマ `semantic-segmentation`）が `cf/shadow` に commit `e90d472a` として入った。
- 10:43:57Z にリポジトリの変数 `PAPERPILOT_INGEST_SHADOW=on`。取り込みの影の `ingest-shadow` job は以後の書き手の run で動く。
- 取り込みの仕事（下の #968 の手順 3〜5）: ingest の形のゲートの判定を `ingest-verdict` に渡し、`cf/shadow` に commit `b92d1247`、`cursor.shadow` = `ca6d098e`（当時の develop の先端）。
- `cf/shadow` への push は Workers Builds も GitHub の run も起こさなかった（前提 2 のとおり。`cf/shadow` は配られない）。
- 訓練の後は `PIPELINE_ENABLED` を削除（今までどおり無い。訓練のときだけ入れる）。`PUBLISHER_ENABLED` は入れたまま。

## 運用: 段階 3 の取り込みの影（#964、PR8e-3b）

GitHub に残る書き手（`regen-themes`・`theme-feeds`・`collect-weekly`）が develop に入れた commit を、Publisher が「取り込みの影」として記録し、一致の割合（集計を作り直しても差分なし＝Publisher なら commit しない割合）を数える。**2026-12-26 10:43:57Z から動いている**（リポジトリの変数 `PAPERPILOT_INGEST_SHADOW=on`、Worker の `PUBLISHER_ENABLED=1`。`ingest-shadow` の job が走り、端点は取り込みトークンで応答する。消し方は下の「止める」）。公開の経路（promote・release）は変数が on でも off でも変わらない（別の job で、誰もそれを待たない。失敗しても run は緑のまま）。

**前提（1 回だけ、オーナー）**: 上の theme-build の影の前提 1〜6（deploy の確認・App の秘密鍵・`PUBLISHER_TOKEN`）が済んでいること。取り込みでは App の token を `contents: read` でだけ作る。

1. **取り込みトークン**（`PUBLISHER_TOKEN` とは別の値。同じ値だと端点は 503 `ingest_token_reuses_publisher_token`）: `umask 077; openssl rand -hex 32 > <手元の chmod 600 のファイル>`。
2. Worker に: `cd apps/api && pnpm exec wrangler secret put PUBLISHER_INGEST_TOKEN < <そのファイル>`。
3. GitHub に（同じ値、標準入力で）: `gh secret set PAPERPILOT_INGEST_TOKEN -R taichiiiiiiii/automatic-paper-search < <そのファイル>`。
4. 確かめ: `wrangler secret list` に `PUBLISHER_INGEST_TOKEN`、`gh secret list` に `PAPERPILOT_INGEST_TOKEN` の名前が出る（値は出ない）。

**始める**（済み。2026-12-26）

1. `printf 1 | pnpm exec wrangler secret put PUBLISHER_ENABLED`（theme-build の影と共通。既に `1` なら不要）。
2. `gh variable set PAPERPILOT_INGEST_SHADOW --body on -R taichiiiiiiii/automatic-paper-search`（ちょうど `on` のときだけ動く。`ON`・`true` では動かない）。
3. 次に 3 つの書き手のどれかが develop に commit すると、その run に job `ingest-shadow` が出る（数分。setup-pnpm と集計の作り直し 1 回）。ログの最後の行が `ingest shadow: HTTP 200 ok=true recorded=true match=…`。
4. 見る: `curl -sS --max-time 30 -H @<PUBLISHER_TOKEN のヘッダーのファイル> https://paperpilot-themes.puuptdbkh082.workers.dev/api/publisher/state` の `ingest_shadow`（`received`・`measured`・`matched`・`match_rate`、`by_source`、新しい 10 行）。一致しない行は `alerts` に `ingest_shadow_mismatch`（どの集計か）。`match: null` は測れなかった行（`error` に `github_5xx`・`app_config`・`rebuild_failed` など）で、割合に入らない。
5. 2026-12-26 の手元の実測では develop の `themes/_quality.json` の `generated_at` が `as_of` と違う（12-11 の regen が壁時計の時刻を入れた）ので、次に regen が `_quality.json` を書き直すまでは `match: false`（`_quality.json=mismatch`）になる見込み。

**取り込みトークンの入れ替え（90 日ごと、D-56-16）**

1. 新しい値を作る（上の 1）。
2. Worker: 今の値を旧い方へ — 手元の今の値のファイルで `pnpm exec wrangler secret put PUBLISHER_INGEST_TOKEN_PREVIOUS < <今の値のファイル>`、続けて `pnpm exec wrangler secret put PUBLISHER_INGEST_TOKEN < <新しい値のファイル>`（この間は新旧どちらも通る）。
3. GitHub: `gh secret set PAPERPILOT_INGEST_TOKEN < <新しい値のファイル>`。
4. 次の書き手の run が `HTTP 200` で通ったら（または 1 週間後）、`yes | pnpm exec wrangler secret delete PUBLISHER_INGEST_TOKEN_PREVIOUS`。古い値のファイルを消す。
5. 期限の表（上の秘密の表）の日付を直す。

**止める**: `gh variable delete PAPERPILOT_INGEST_SHADOW`（次の run から job が skip）。端点ごと止めるなら `yes | pnpm exec wrangler secret delete PUBLISHER_ENABLED`（404）か `PUBLISHER_INGEST_TOKEN` を消す（503）。どれも公開には影響しない。

## 運用: 段階 3 の取り込みの仕事を Container のゲートで確かめる（#968、PR8e-3c-1）

PR8e-3b の取り込みの影の行の「集計を作り直して同じバイト」は GitHub の runner の申告。PR8e-3c-1 で、同じ commit を Container の中で ingest の形のゲートにかけられるようになり、PR8e-3c-2 で、その判定を本番 Worker の運用者の route（`POST /api/publisher-jobs/ingest-verdict`）が読み直して Publisher に記録し、差があれば `cf/shadow` に commit する（手順 5〜6）。**訓練の間だけ動く**: `PIPELINE_ENABLED` は普段は無い（pipeline Worker の `/api/pipeline/*` は 404。訓練のときだけ入れる）、`PUBLISHER_ENABLED` は 2026-12-26 から `1`（本番 Worker の `/api/publisher*` は Bearer で応答する）。

1. 前提: 上の「pipeline の影の run」の前提（`pipeline-deploy.yml` の dispatch で配備済み、`PIPELINE_ENABLED`、Bearer のヘッダーのファイル）。
2. 取り込みの影の行（`/api/publisher/state` の `ingest_shadow` の新しい 10 行）から T（書き手の commit）を選ぶ。cursor は自分で選ばない: **`/api/publisher/state` の `cursor.shadow`（Publisher DO に保存した cursor）をそのまま使う**（PR8e-3c-2 の route は、これと違う cursor の判定をすべて断る。`null` なら先に影の theme build を 1 回通す）。木: `gh api repos/taichiiiiiiii/automatic-paper-search/git/commits/<sha> --jq .tree.sha`（両方）。順の確かめ: `gh api repos/taichiiiiiiii/automatic-paper-search/compare/<cursor>...<T> --jq .status` が `ahead` か `identical`、**T が develop 上にあること**: `gh api repos/taichiiiiiiii/automatic-paper-search/compare/<T>...develop --jq .status` が `ahead` か `identical`（`behind`・`diverged` なら PR の枝などの commit。route も `tip_not_on_develop` で断る）。
3. 本文 `{"slot":"shadow-0","runId":"ingest-<短い名前>","lane":"background","args":[],"gate":{"mode":"ingest","tip":"<T>","tree":"<T の木>","cursor":"<cursor>","cursor_tree":"<cursor の木>"}}` で `POST /api/pipeline/start`（202）。`args` は空、`features` は書かない（書くと 400 `ingest_with_args`）。egress は codeload だけ。
4. `/api/pipeline/status` の `summary.gate_verdict`（`mode: "ingest"`、`verdict`、`failures`、`changed`、`tree`、`files_sha256`、`reason`）と `release`（`pass` なら `state: "written"` と目録の key、`kind: ingest`）。`gate.json` は出力から読める。`changed: false` = 集計を作り直しても T と同じ（runner の申告の `match` と比べる）。
5. **判定を Publisher に渡す（PR8e-3c-2）**: 本番 Worker で `PUBLISHER_ENABLED=1`（と `PUBLISHER_TOKEN`、App の秘密鍵）がある間だけ。`curl -sS --max-time 120 -H @<PUBLISHER_TOKEN の Bearer のヘッダーのファイル> -H 'content-type: application/json' -d '{"slot":"shadow-0","run_id":"<runId>","manifest_key":"<release.key>"}' https://paperpilot-themes.puuptdbkh082.workers.dev/api/publisher-jobs/ingest-verdict`。答え: `state` = `committed`（`cf/shadow` に commit、`commit_sha`・`changed` = cf/shadow との差のパス）/ `unchanged`（cf/shadow が既に T の P を配っている）/ `already_applied`（同じ run の 2 回目）、`cursor` = T、`aggregate_changes`（Container が T と違うバイトに作り直した集計）、`removed`・`removed_by_known`、`rows`（判定を書いた取り込みの影の行の数）。断り（`ok: false`）: `stage: release`（目録・判定の食い違い。何も書かない）、`stage: job` の `cursor_mismatch`・`cursor_unset`・`cursor_not_ancestor`・`tip_not_on_develop`・`release_not_tip`・`removed_mismatch`（仕事は `failed`、cursor はそのまま）。`/api/publisher/state` で `cursor.shadow` = T、`ingest_verdicts.recent`、`ingest_shadow` の T の行の `container_verdict`・`runner_report`（`GET /api/publisher/state` の行は数だけ。行の中身は DO の行 `ishadow:*`）。
6. **終わり**: 毎回 `PIPELINE_ENABLED` を削除し、`/api/pipeline/status` が 404、生きているインスタンスが 0、本番の `/api/health` が受け付けることを確かめる。`PUBLISHER_ENABLED` は 2026-12-26 から入れっぱなし（外すときだけ `yes | pnpm exec wrangler secret delete PUBLISHER_ENABLED`、`/api/publisher/state` が 404）。DO の 5 分ごとの alarm は止まらない（design 57 §12 PR4 (10)）。
7. **ingest の release にも上限がある・集計の信頼（#973 の 4）**: ingest の release も theme build と同じ `MAX_FILES = 256`（P 全部）に縛られる。超えると `release_too_large` で列に入れる前に断られる（P は 2026-12-26 に 64 ファイル＝16 テーマで、約 60 テーマまで）。また集計 3 ファイル（`themes-manifest.json`・`themes/_quality.json`・`lineage-quality-v1.json`）は Container が作り直した値をそのまま信じている（D-57-17）。GitHub 側の値との比較か出力の守り（(7)(b)）で閉じるのは段階 4 の前（#973 の 5・6）。それまで `cf/shadow` は配られず、公開の基準には触れない。#973 の 6（D-57-21）から、T の blob と違う集計は版の行の `aggregates_unverified`（theme build の答えの `aggregates_unverified`、ingest の答えの `aggregate_changes`）に出る。影では断らない（`_quality.json` が出るのは今は想定どおり）。影以外のチャネルでは、その版は断られる。
8. **中身の無い待ちの item（#973 の 3）と、取り残された commit X（#973 / #974 の再レビュー）**: `{}`（中身の無い）の ingest の item が待っている間に Container の run を入れると 409 `plain_ingest_pending`（逆も同じ）。先に待っている item を処理してから入れ直す。中身の無い `{}` の item は、およそ 30 分の `code_drift_timeout` まで待つ。待っている間に修復が積んだ rebuild の item が先に claim を取ることがあり（`no_stage3_handler` で defer される）、それも timeout まで続く。`cf/shadow` が commit X まで進んだのに record が走らなかった場合（Worker が record の前に止まる）は、lease が切れて同じ run を呼び直すと、仕事は X の上に `[X, T]` の新しい commit X' を積み（変更ファイルが 0 件でもよい）、record で flip し、cursor は T に進む。`unchanged` にするのは、`cf/shadow` の先頭が指し先（pointer）の commit と同じで、かつ差が無いときだけ。修復や flip を待つ必要は無い。ただし再実行はふつう 2 回要る: 修復が X を superseded にして rebuild の item を積んでいると、1 回目はその rebuild を先に claim して `no_stage3_handler` で defer し（約 1 分の待ち）、2 回目で run の item が X' を積んで flip する。1 回目が `no_stage3_handler` で終わっても失敗ではない。X' の flip では、X の committed のままの版は rebuild 無しで superseded にする。修復が X のために積んだ rebuild（理由が `repair refused <X の版>` だけのもの）も同時に閉じる（`done` / `settled_by_flip`）。運用者やほかの理由でも頼まれた rebuild は待ちに残る。DO 側の `unchanged` の 409 `shadow_ref_ahead_of_pointer` は、その保険として残している。
   - **409 `ingest_run_pending`（#990 の 3）**: 別の run id の ingest がすでに待っているとき、新しい run は入らず、409 の本文の `pending_run_id` が待っている run を指す。運用は、その待っている run を先に済ませ（`ingest-verdict` を呼び直して flip まで進めるか、およそ 30 分の `code_drift_timeout` を待つ）、そのあとで B（新しい run）をやり直す。同じ run id で slot か manifest_key が違うものは 409 `run_id_reused`（別の release を同じ id で入れ直さない。新しい run id で入れる）。同じ run id・同じ slot・同じ manifest_key の再依頼は、これまでどおり待っている item に合流する。
   - **注意（#990 の low）**: `ingest_run_pending` が出るのは A が **pending（まだ claim されていない）あいだだけ**で、A が claimed（実行中）になると出ない。また、アラート `request_commit_superseded_by_ingest` は ingest の flip に限らず、失敗した shadow request の version 以外の **ほかの shadow flip すべて**（後続の publish など）でも、request ごとに 1 回出る。
9. **`PUBLISHER_ENABLED` を入れる前に、古い待ちの rebuild が無いことを確かめる（#973）**: PR #976（2026-12-26 マージ）より前に保存された待ちの rebuild には、まとめられた依頼の理由（`payload.also`）が無い。そのまま残っていると、運用者やほかの理由でも頼まれた rebuild が X' の flip で一緒に閉じられることがある。#976 より前に `PUBLISHER_ENABLED` を一度も入れていなければ、待ちの item は無い（この確かめは要らない）。入れたことがあるときは、外している間 `/api/publisher/state` は 404 で中を読めないので、入れた直後、**`shadow-build`・`ingest-verdict` を呼ぶ前に** `GET /api/publisher/state` の `queue` に `kind: "rebuild"` が無いことを見る。`queue` には理由も入れた時刻も出ず、修復は外している間も rebuild を積むので、古いものか新しいものかは区別できない。どちらでも、あれば影の run を始めず、`PUBLISHER_ENABLED` を外して #973 に書き、片付け方を決めてから入れ直す。
10. **影の cursor は前にしか進まない（#973 の 5、D-57-20）**: theme build の影（`shadow-build`）が `cursor_regress` で `failed` になったら、その run は `/api/publisher/state` の `cursor.shadow` より古い（または横の）develop の commit で作られている。何も書かれていない。今の develop の先端で run を作り直して渡す。`cursor_moved` は、仕事が claim してから登録するまでに cursor が動いたとき（何も書いていない）。#986 から item は列に戻る（`item_outcome: "retry"`）ので、**同じ本文でもう一度呼ぶ**。次の呼び出しは新しい cursor で T を比べ直し、T がその子孫なら commit、古ければ `cursor_regress` で `failed` になる（そのときは上のとおり今の develop の先端で run を作り直す）。#986 より前の Worker では `cursor_moved` で run が `failed` になり、もう一度呼ぶと `request_already_failed` だった（そのときも run を作り直す）。アラートの `cursor_not_advanced` は、flip したのに cursor を動かさなかった（証が無い・古い）ことの知らせで、公開には影響しない。次の取り込みは今の cursor から比べ直す。
11. **Container の仕事の印と証（#986、D-57-22）**: Container の仕事は Worker の route（`shadow-build`・`ingest-verdict`）だけが列に入れ、その版を登録する。運用者が `PUBLISHER_TOKEN` で `/api/publisher/enqueue` に `shadow-run-` の request id や run を名指す ingest を送ると 400 `container_job_internal_only`、`/api/publisher/register_version`（と `done`）に `cursor_from`・`aggregates_unverified` を書くと 400 `internal_proof_field`、Container の仕事を登録しようとすると 409 `container_job_internal_only`（どれも何も書かない）。手で通す道は無い: route を呼び直す。#986 の配備より前に入った `shadow-run-` の item は印が無くても Container の仕事として扱われ、同じ route で続きを処理できる。

## 運用: 本番用の releases バケット（#963 の 4、D-57-23）

- バケット `paperpilot-releases-prod`（2026-12-26 に `wrangler r2 bucket create` で作成）。**非公開**: r2.dev の URL は無効、独自ドメインなし。公開にしない（配るのは段階 4 の Pages Function だけで、Worker の binding で読む）。
- binding は本番の Worker（`apps/api/wrangler.jsonc`）の `PROD_RELEASES_BUCKET` だけ。`wrangler.pipeline.jsonc` には絶対に足さない（pipeline の Worker と Container が prod の版を書けなくするため。`test/publisher/review-963-prod.test.ts` が固定）。影は今までどおり `RELEASES_BUCKET` = `paperpilot-pipeline-shadow`。
- 開ける PR（#1082）の後、最初の `apply` までは空。書くのは運用者の公開の仕事だけ。確かめ: `cd apps/api && pnpm exec wrangler r2 bucket dev-url get paperpilot-releases-prod`（「disabled」）、`pnpm exec wrangler r2 bucket domain list paperpilot-releases-prod`（なし）。
- この binding を足した PR の merge は Workers Builds で本番の Worker を deploy し直す。merge の後に `pnpm exec wrangler deployments list` で merge より新しい版があること（binding が拒まれると古い版が残り、後の deploy も止まる）と `/api/health` を確かめる。
- prod の T の鮮度（D-57-23）: prod の版は T が指し先の版の `base_tip` の子孫で、develop の先端から 50 commit・2 時間以内のときだけ。断りの符号は `prod_freshness_required`・`pointer_moved`・`tip_too_far_behind`・`tip_too_old`（409）、`bad_prod_freshness`・`prod_freshness_not_prod`（400）。修復で古くなった版は `superseded` と rebuild になる（今の先端から作り直す）。
## 運用: 段階 3 の A1 を数える — GitHub の promote commit P を Container のゲートで再生する（#992）

段階 3 の受け入れ A1（「GitHub の P と同じ候補で、同じ判定・同じバイトが 10 回続けて」）の数え方。Container は theme の CLI を動かさず、GitHub の P^..P のテーマのファイルを P のバイトのまま T = P^ の上でゲートに通す（design 57 §5.6「P の再生」、D-57-24）。本番 Worker の運用者の route `POST /api/publisher-jobs/replay-verdict` がその判定と版を P と比べ、P ごとに 1 行と連続一致を Publisher DO に記録する。**列・版・cursor・`cf/shadow`・公開には何も書かない。** 訓練の間だけ: `PIPELINE_ENABLED` は普段は無い。

1. **P を選ぶ**: `PAPERPILOT_REPLAY_SHADOW=on`（repo の変数。見るだけの job `ingest-shadow` が theme-on-demand・会議の promote の後に P を Publisher に知らせる）なら `/api/publisher/state` の `replay.pending`（まだ再生していない theme-on-demand の P）から。変数が off のときや古い P は手で: `gh api 'repos/taichiiiiiiii/automatic-paper-search/commits?sha=develop&per_page=100' --jq '.[] | select(.commit.message | startswith("data(themes): on-demand generation of")) | .sha'`。最初の 1 回は `1d5c821974910477788c417548ba8c438ff707d5`（2026-12-10、Knowledge Distillation）。
2. **T と木**（P の親は 1 つ。2 つなら再生しない）:
   ```bash
   P=1d5c821974910477788c417548ba8c438ff707d5
   T=$(gh api repos/taichiiiiiiii/automatic-paper-search/commits/$P --jq '.parents | if length == 1 then .[0].sha else error("not one parent") end')
   P_TREE=$(gh api repos/taichiiiiiiii/automatic-paper-search/git/commits/$P --jq .tree.sha)
   T_TREE=$(gh api repos/taichiiiiiiii/automatic-paper-search/git/commits/$T --jq .tree.sha)
   gh api repos/taichiiiiiiii/automatic-paper-search/compare/$P...develop --jq .status   # ahead か identical
   ```
3. **前提**: 上の「pipeline の影の run」の前提（`pipeline-deploy.yml` の dispatch で、この PR の後の image が配備済み、`PIPELINE_ENABLED` を入れる、Bearer のヘッダーのファイル）。
4. **run を始める**（`args` は空、`features` は書かない。書くと 400 `replay_with_args`。egress は codeload だけ）:
   ```bash
   RUN=replay-$(date +%Y%m%d%H%M)
   jq -n --arg r "$RUN" --arg t "$T" --arg tt "$T_TREE" --arg p "$P" --arg pt "$P_TREE" \
     '{slot:"shadow-0",runId:$r,lane:"background",args:[],gate:{mode:"replay",tip:$t,tree:$tt,promoted:$p,promoted_tree:$pt}}' > body.json
   ```
   で `POST /api/pipeline/start`（202）。
5. **終わったら `/api/pipeline/status`**: `summary.gate_verdict` が `mode: "publish"`・`verdict`（`pass`・`fail`）・`tree`。`reason: "not_a_promote"` = P^..P がテーマの promote の形でない（削除・テーマの外のパス。再生しない P）。`release` は `pass` なら `state: "written"` と `key`（kind `publish`、`base_tip` = T）。Container のログの `PAPERPILOT_RUN_REPLAY` の行（`theme_files`・`aggregates`・`event_time` = P の品質表の `as_of`・`tree_is_p`）。
6. **比べて記録する**（`pass` なら `manifest_key` に `release.key`、`fail` なら書かない）:
   ```bash
   curl -sS --max-time 120 -H @<PUBLISHER_TOKEN の Bearer のヘッダーのファイル> -H 'content-type: application/json' \
     -d "$(jq -n --arg r "$RUN" --arg p "$P" --arg k "<release.key>" '{slot:"shadow-0",run_id:$r,promoted:$p,manifest_key:$k}')" \
     https://paperpilot-themes.puuptdbkh082.workers.dev/api/publisher-jobs/replay-verdict
   ```
   答え: `state: "recorded"`（`match`・`match_exact`・`differing`（違う配るパス、20 件まで）・`masked`（`themes/_quality.json` が `generated_at` だけ違う）・`tier_match`・`tree_match`・`as_of_match`・`streak`・`streak_exact`）/ `already_applied`（その P はもう記録済み。何も数えない）。断り（`ok: false`、何も記録しない）: `stage: input`（本文）、`stage: release`（`verdict_missing`・`not_a_replay`・`manifest_key_required`・`release_without_pass`・`verdict_unchanged`・目録の食い違い）、`stage: github`（`promoted_not_on_develop`・`promoted_not_single_parent`・`base_not_parent`（run の T が P の親でない）・`not_a_promote`・`github_<status>`）。
7. **数を見る**: `GET /api/publisher/state` の `replay`: `replayed`・`matched`・`matched_exact`・`matched_masked`・`mismatched`・`streak`（masked を含む連続一致）・`streak_exact`（全バイト一致の連続）・`best_streak*`・`recent`・`pending`。不一致ならアラート `replay_mismatch`（連続は 0 に戻る）。A1 は `streak` が 10（masked を数えるかはオーナーの判断、#875 の D1。数えないなら `streak_exact`）。
   - `gaps`: `streak` の隣に出る。replay-verdict が「使える判定が無い」と断った回数（`verdict_missing`・`verdict_invalid`・`release_without_pass`・目録や object の食い違いなど）。`gaps` が 0 でないときの `streak` は、連続した P の並びとは限らない（断った P を数え直してから 10 を判断する）。`not_a_replay` は何も記録しない（`gaps` にも数えない）。
   - 内部の 16 桁の接頭辞の集合（`seen_count`、2000 件まで）が、行の上限（300 行）で外れた P を数え直さないために残る。外れた P を再生しても `already_applied`。
   - 注意: `pending` は取り込みの影の行 `ingest_shadows` から作る。theme-on-demand の知らせ（`PAPERPILOT_REPLAY_SHADOW=on`）は取り込みの影と**同じ 300 行の上限**を共有するので、古い P から外れる。外れる前に再生するか、手で P を選ぶ（手順 1）。
8. **見込み**: 古い P（`1d5c8219` など）は P の時より新しい image のコードで流れるので、ゲートや集計の作り方が変わっていれば不一致になることがある（そのときは `differing` を #875 に書き、A1 は新しい P で数える）。`_quality.json` の `generated_at` は今の promote が壁時計の時刻を書くので、`masked` になる見込み。
9. **終わり**: 毎回 `PIPELINE_ENABLED` を削除し、`/api/pipeline/status` が 404、生きているインスタンスが 0、本番の `/api/health` が受け付けることを確かめる。replay の run の版を `shadow-build` に渡さない（#994 のレビューから、run の記録の `promoted`・`promoted_tree` を目録の `replay` と `gate.json` の R2 customMetadata に付ける。付いた release は `shadow-build` が 409 `replay_release` で断り、`cf/shadow` にも DO にも何も書かない。逆に `replay-verdict` は P の組が付いた run だけを P の再生として受け、theme build の run や別の P' の再生は `not_a_replay` で何も記録しない）。
   - スモーク（`containerGateSmokeCli.ts --mode replay`）は P の tarball の配るファイルと門を通した木の違うパスを `PAPERPILOT_REPLAY_DIFF`（と `  differs: <path>` の行）に出す。

## 運用: 段階 4 の準備 — 生成とは別の Container で版を確かめる verify の run（#1044、PR-d の前半）

影だけ。Publisher・指し先・公開には触れない。V の起こし方は 2 つ: (前半の形) A の版が R2 にできてから V を起こす、(prefetch の形、後半) A と同時に V を起こし、V が T を先に取って A の版を待つ（下の「L2」）。費用は前半の形で 1 件 約 $0.008、prefetch の形は待ちの分が足され 10 分の待ちで約 $0.013（standard-3）。

前提（☐ 承認）: この PR の merge の後に `pipeline-deploy.yml` で Worker と image の両方を新しくする（古い Worker は `mode: "verify"` を 400 `invalid_gate` で断る。古い image は判定なしで版を書かない）。上の「有効にする」の後で。

順序と禁止事項（#1045 のレビュー）:

- **本番の Worker（`paperpilot-themes`、Publisher の仕事の口）を先に**: この PR を含む版が本番で動いている（`apps/api` の merge の Workers Builds の deploy が済み、`wrangler deployments list` に merge 後の版がある）ことを確かめてから、pipeline の Worker と image を新しくし、V を 1 つでも作る。本番の Worker が古いと、V の版を `shadow-build` が theme build として `cf/shadow` に commit し cursor を動かす。
- **本番の Worker を、この PR より前の版に戻さない**: V の版が R2 に残っている間は（目録に `verify` がある版の有無は R2 の `releases/shadow/` で確かめる）、rollback でこの PR より前の版にしない。古い版は V を断らない。
- **V の run を `shadow-build`・`ingest-verdict`（`replay-verdict`・`rollback-run` も）に渡さない**: この PR 以降はどれも 409 `verify_release` で断り、何も書かない。V の版は PR-e まで読み手が無い。
- **#1046（pipeline の自動 deploy）との順番**: #1045 → 本番 Worker の版を確かめる → #1046 → 手動の `pipeline-deploy.yml` を 1 回 → L2。#1046 を merge しても、repo の変数 `PAPERPILOT_PIPELINE_AUTO_DEPLOY` は **作らない・on にしない**（無い・`on` 以外 = 自動の配備はしない）。on にすると `apps/**` などの develop への push のたびに pipeline の Worker と image が配られ、配備は動いている DO をリセットする（#1043）。とくに A と V の組（L2）の最中に配られると、V の待ちは storage から続くが、A と V が別の版の Worker と image で動くことになる。on にするのは #1046 の runbook の前提（#1049 の掃除など）がそろってから、L2 の外で。
- 練習の終わりに必ず `PIPELINE_ENABLED` を消す（下の 6）。

1. 両方の slot が `running: false`、ほかの run が動いていないことを確かめる。
2. A: 上の「ゲートのある影の run と影の版（#884・#890）」の手順で、`gate` に `"code":"image"` を付けた theme build を `shadow-0` で回す。T（`gate.tip`）は **image を作った commit**（image の形は image の閉包だけを通すので、別の T は `code_drift` で版なしになる）。start の本文の `runId` を `ARUN`、`/status` の `release.key` を `AKEY` として控える（`release.state` が `written`。V の本文が `ARUN` と `AKEY` の両方を使う）:
   ```bash
   ARUN=<A の runId>            # A の start の本文の runId
   AKEY=<A の release.key>      # A の /status（slot shadow-0）の release.key
   T=<image を作った commit>   TREE=<その木>
   ```
   `summary.gate_verdict.verdict` が `pass` でなければ V は断られる（409 `verify_source_not_passed`）。ゲートは pass なのに版が `skipped` なら 409 `verify_source_release_skipped`（`/status` の `release.reason` を見て A をやり直す）。
3. V（A と同じ T、別の slot、新しい runId）:
   ```bash
   V=verify-$(date +%Y%m%d%H%M)
   jq -n --arg r "$V" --arg a "$ARUN" --arg k "$AKEY" --arg t "$T" --arg tr "$TREE" '{slot:"shadow-1",runId:$r,lane:"background",args:[],
     gate:{mode:"verify",tip:$t,tree:$tr,code:"image",verify_run:$a,verify_slot:"shadow-0",verify_manifest:$k}}' > body.json
   curl -s -X POST "$U/api/pipeline/start" -H @"$H" -H 'content-type: application/json' --data @body.json
   ```
   202 でなければ、答えの `error`（`verify_source_missing`・`_not_passed`・`_release_skipped`・`_mismatch`・`_invalid`・`verify_check_failed`、design 57 §19.7.2 の表）を見る。何も書かれていない。
4. 終わったら `/status`（本文 `{"slot":"shadow-1"}`）: `summary.gate_verdict` が `mode: "publish"`・`verdict: "pass"`、`summary.image_code` がある、`release.state: "written"`。Container のログに `PAPERPILOT_RUN_VERIFY {"base":"<T>","theme_files":<数>,...}`。目録を落として（読むだけ、上の手順 4 と同じ）`verify.run` = A、`verify.manifest_key` = `AKEY`、`gate_code: "image"`、`verify.aggregates_match` を見る（`false` は V の集計が A と違うという意味。PR-f の 10 組の一致で数える。`/status` の `release.verify` と `release.aggregates_match` にも同じものが出る。`aggregates_match: false` の扱いは PR-e の前に決める、design 57 §19.7.2）。A と V の目録の theme ファイルの `sha256` が同じこと。
5. V が落ちた・断られたら、新しい runId で 3 をやり直す（A の版は残る）。
6. 後片付けは上と同じ（両方の slot を stop、`PIPELINE_ENABLED` を消す、`/status` が 404、Container 0 台、本番の `/api/health` が `accepting:true`）。結果は #1044 に日本語で書く。

### L2: A と V の組を 1 回（design 57 §19.5 の L2、前半と後半の両方）

前提（☐ 承認）: #1045 と後半の PR の両方が merge 済みで、本番 Worker の版が merge の後のもの（上の「本番の Worker を先に」）、そのあと `pipeline-deploy.yml` を 1 回（Worker と image の両方が後半の PR を含む）。`PAPERPILOT_PIPELINE_AUTO_DEPLOY` は無いか off。配備の直後の最初の start は起動が 13〜18 s 長いので、L2 の前に別の run（上の「非 gated の短い run」など）を 1 回流しておくか、その A を数えない。T は **image を作った commit**（`pipeline-deploy` の headSha）とその木。テーマは監査済みでなく、`meta.depth` が引数と合うもの（quick の引数なら Semantic Segmentation、`git show <T>:data/published/themes/<slug>/lineage.json | jq .meta.depth`）。

1. 両方の slot が `running: false`、ほかの run（`pacer-measure`・`theme-on-demand`・`regen-themes`）が動いていない。`PIPELINE_ENABLED` を入れ、tail を背景で始める（上の「有効にする」）。
2. **prefetch の形（本番に近い形）**: A と V をほぼ同時に起こす。V を先に起こしてもよい（V は A が現れるのを 5 分まで待つ）。
   ```bash
   T=<image を作った commit>   TREE=$(git rev-parse "$T^{tree}")
   ARUN=theme-$(date +%Y%m%d%H%M)  VRUN=verify-$(date +%Y%m%d%H%M)
   jq -n --arg r "$ARUN" --arg t "$T" --arg tr "$TREE" '{slot:"shadow-0",runId:$r,lane:"quick",
     args:["--theme","Semantic Segmentation","--depth","1","--seeds","5","--width","8"],
     features:{arxiv_html:"on",arxiv_html_max_fetches:10,crossref_references:"on",dblp_venues:"on",s2_descendant_search:"off"},
     gate:{tip:$t,tree:$tr,code:"image"}}' > a.json
   jq -n --arg r "$VRUN" --arg a "$ARUN" --arg t "$T" --arg tr "$TREE" '{slot:"shadow-1",runId:$r,lane:"background",args:[],
     gate:{mode:"verify",prefetch:true,tip:$t,tree:$tr,code:"image",verify_run:$a,verify_slot:"shadow-0"}}' > v.json
   curl -s -X POST "$U/api/pipeline/start" -H @"$H" -H 'content-type: application/json' --data @a.json
   curl -s -X POST "$U/api/pipeline/start" -H @"$H" -H 'content-type: application/json' --data @v.json
   ```
   A の `args`・`features` は theme-on-demand の quick の段と同じにする（上の「新しい分野の形」）。V の start が 409 `verify_prefetch_slot` なら V の slot が A と同じ。
3. 両方の `/status` を 15〜20 s ごとに、A（`{"slot":"shadow-0"}`）が `running:false` で `release.state` が決まり、V（`{"slot":"shadow-1"}`）が `running:false` になるまで取り、**毎回の JSON を保存する**（次の start が上書きする）。V の待ちは `run.verifyWait` に出る: `polls` が増える、`source_seen_at`・`source_started_at` が入る、A の要約の後に `source_summary_seen_at`（A の要約を最初に見た問い合わせ。その前の最後の問い合わせは `source_summary_unseen_at`、V の復元より前に A が終わっていたときは付かない）、版が解けると `resolved_at` と `run.verify`（印）が入る。待ちが終わったときは `verifyWait.error`（design 57 §19.7.3 の表）と `ended_at`、V は判定なしで終わり（60 s で終わらなければ DO が壊して `outcome: "stopped"`）、版なし。
4. 合格（design 57 §19.5 の L2）:
   - A: `summary.gate_verdict.verdict: "pass"`、`release.state: "written"`（観察のために影の間は A のゲートも残す）。
   - V: `summary.gate_verdict` が `mode: "publish"`・`verdict: "pass"`、その `tree`・`files_sha256` が A の `summary.gate_verdict` と同じ。`release.state: "written"`、`release.verify.run` = `ARUN`、`release.verify.manifest_key` = A の `release.key`、`release.aggregates_match` を記録（`false` は数え方を PR-e の前に決める）。
   - 時間: **合格の線ではなく数を記録する**。`run.verifyWait.summary_at − run.verifyWait.source_summary_seen_at`（と、`source_summary_unseen_at` があればその差も。本当の値は両者の間）。見込みは **55〜90 s**: 今の形ではゲートを A と V の両方で回す（V のゲートは standard-3 で 50〜75 s）ので、30 s の目標には届かない。30 s にはゲートを生成の Container から確かめる Container へ移す必要がある（#1052）。`source_summary_seen_at` は、包みが 5 s ごとに問い合わせている間は A の本当の要約から最大 5 s 遅れるが、T の取得・復元の間は V の alarm（30 s ごと）だけが進めるので最大 30 s 遅れうる（`polls` と `source_seen_at` で見分ける）。あわせて `resolved_at − source_summary_seen_at`（A の版ができて V に届くまで）と、V の `summary.gate_verdict.ms`（届いてからの V のゲート）、`fetch_ms + restore_ms`（A の間に隠れた T の準備）を書く。
   - V の目録（`release.key` の `releases/shadow/*.json`、読むだけ）の `verify` に印、`gate_code: "image"`。V の run の目録（`shadow/shadow-1/<VRUN>/manifest.json`）の `verify_wait` が `/status` と同じ。
5. **前半の形（比べるため、任意）**: A が終わった後に、上の 3（`verify_manifest` = A の `release.key`、`prefetch` なし）で V' を新しい runId で起こす。V' の判定・`files_sha256` が V と同じこと、V' の `fetch_ms + restore_ms` が V の時間に足されていることを比べる。
6. 失敗の練習（任意、どれも版なし・slot が空くこと）: A を `stop` する → V が 409 `verify_source_not_passed` で 30〜60 s のうちに終わる。V だけ起こして A を起こさない → 5 分で `verify_source_missing`。
7. 後片付けは上の 6 と同じ。結果（両方の `/status` の数、時間、印）は #1044（と #1011）に日本語で書く。続けて影で 10 組の一致を数える（PR-f）。

### L2': ゲートを V へ移した形（#1052、design 57 §19.7.4・D-57-36）と 3 つの形の比べ

前提（☐ 承認）: #1045・#1051・#1052 が merge 済み、本番 Worker と `pipeline-deploy.yml`（Worker と image）がその後のもの、`PAPERPILOT_PIPELINE_AUTO_DEPLOY` は無いか off。T・テーマ・`args`・`features` は上の L2 と同じにし、**3 つの形を同じ T・同じテーマで続けて**流す（間に配備をしない。配備の直後の 1 回目は数えない）。

1. **(1) A だけ**: 上の `a.json`（`gate:{tip,tree,code:"image"}`、V なし）だけを起こす。時間 = A の `/status` の `run.summary` が入った時刻 − `run.startedAt`（依頼の始め → A の判定）。A の `summary.gate_verdict.ms` も書く。
2. **(2) 今の二重**: 上の L2 の 2（`a.json` + `v.json`）。時間 = V の `run.verifyWait.summary_at − ` A の `run.startedAt`。
3. **(3) 移した形**: A を `gate:{mode:"candidate",tip:$t,tree:$tr}`（`code` は付けない）、V を `gate:{mode:"verify",prefetch:true,verify_source:"candidate",tip:$t,tree:$tr,code:"image",verify_run:$a,verify_slot:"shadow-0"}` で、ほぼ同時に起こす。
   ```bash
   jq '.gate = {mode:"candidate", tip:.gate.tip, tree:.gate.tree} | .runId = "'"$ARUN"'c"' a.json > a-cand.json
   jq '.gate.verify_source = "candidate" | .gate.verify_run = "'"$ARUN"'c" | .runId = "'"$VRUN"'c"' v.json > v-cand.json
   curl -s -X POST "$U/api/pipeline/start" -H @"$H" -H 'content-type: application/json' --data @a-cand.json
   curl -s -X POST "$U/api/pipeline/start" -H @"$H" -H 'content-type: application/json' --data @v-cand.json
   ```
   合格: A の `/status` は `release: null`、`candidate.state: "written"`・`gated: false`・`key` が `candidates/shadow/` で始まる、`summary` に `gate_verdict` が無い。A の run の目録に `gate.json` が無い。V は `summary.gate_verdict` が `mode: "publish"`・`verdict: "pass"`、`release.state: "written"`、`release.verify.source: "candidate"`、`release.verify.manifest_key` = A の `candidate.key`、`aggregates_match: null`。`releases/shadow/` に A の版が**無い**（`wrangler r2 object get` で A の runId の鍵が無いこと。読むだけ）。時間 = V の `run.verifyWait.summary_at − ` A の `run.startedAt`。
4. 記録する数（合格の線ではない）: (1)・(2)・(3) の時間と差 (2) − (1)、(3) − (1)。見込みは (2) − (1) = 55〜90 s、(3) − (1) = 5〜15 s（未実測）。あわせて (3) の `source_summary_seen_at − ` A の要約、`resolved_at − source_summary_seen_at`（候補が V に届くまで）、V の `gate_verdict.ms`。
5. 失敗とやり直しの練習（任意）: (3) の A を `stop` → V が `verify_source_not_passed`、版なし。V だけのやり直し: (3) の V が終わった後、同じ `a-cand.json` の候補に `verify_manifest` = A の `candidate.key`（`prefetch` なし）で V' を新しい runId で起こし、判定・`files_sha256` が V と同じこと（A は起こし直さない）。
6. 後片付けは上と同じ。結果は #1052 に日本語で書く。

## 運用: 段階 4 の通し練習 A — 本物の A・V の記録に「確かめだけ」をかける（影、公開なし。design 57 §19.8.6 の練習 A）

目的は 1 つ: 本番の公開の仕事が見る証の規則を、本物の run の記録で動かすこと（2026-12-28 に合格、#1073）。**開ける PR（#1082）の後は本番の channel が開いている。この練習では `apply` を絶対に付けない。** 付けなければ、develop・指し先・prod のバケット・DO の行は変わらない。使うのは `POST /api/publisher-jobs/prod-publish` の `apply` なし（確かめだけ）だけ。

始める前に: 下の「最初の本番の公開」の**手順 1・2・3・4・5 をこの順で**使う（手順 5-2 は要らない。手順 6 から後は、片付けで借りる手順 10 の 2 のほかは使わない）。この節で「手順 N」は下の節の番号、ただの数字はこの節の番号。どこでやめても、必ず 9 の片付けをする。**00:30 UTC（日本時間 9:30）をまたぐ時間には始めない**（毎日の見張りが `accepting:false` を問題として知らせ、月曜は bot の仕事も動く）。`GET /api/publisher/state` は `rollback_hold: false`、`unattributable`・`reverted_tips` の `prod` が無いか `null`。

1. **テーマを選び、変数を入れる**: develop にまだ無く、公開済みテーマの別名でもないもの。`git fetch origin && git show origin/develop:data/published/themes/themes-manifest.json | jq -r '.[].slug'` の一覧と目で比べる（仕事が断れる別名は一部だけ。下の「別名」）。決めたら手順 1（変数と作業用の置き場所）を流す。
2. **マージを止め、配備する（☐ 承認）**: この手順を足した PR が merge され、`( cd apps/api && pnpm exec wrangler deployments list )` に merge より後の版があるのを見てから、`gh workflow run pipeline-deploy.yml -R "${R:?}" --ref develop -f sync_secrets=false` を流し、成功を待つ。ゲートのずれの集合（`rules.ts` など）は #1069・#1072・#1075 とこの手順を足した PR で変わったので、古い image では V が `code_drift` で版を書かない。流した時から 9 が終わるまで develop に何も入れない。`PIPELINE_ENABLED` は**この後**、手順 4 で入れる（順番を逆にしない。上の「有効にする」）。
3. **窓を始める（☐ 承認。本番の訪問者の依頼が止まる）**: 公開しない練習では、受付（KV）を止めずに develop の見張りで代えてよい（手順 2 の 2 を飛ばし、A の前・run の間・答えの前後で `git ls-remote origin refs/heads/develop` が同じことを見る。動いたら最初からやり直す。9 の KV を戻す所も要らない）。**本番の公開では代えられない。手順 2 のとおり止める。** 代えないときは、手順 2 の 1〜4 を全部流す。本番の KV を `accepting=false` にするので、9 で必ず戻す。最後の比べで **`T` が `pipeline-deploy` の配った commit と同じ**こと。違えば 2 の配備からやり直す。
4. **前の値を控える**: 手順 3（`before.json`。`BACK` は練習では使わない）と `git ls-remote origin refs/heads/develop`。
5. **A と V をほぼ同時に起こす**。手順 4 をそのまま流す（`PIPELINE_ENABLED` もそこで入れる。A は `lane: "quick"`・`gate.mode: "candidate"`、V は別の slot で `mode: "verify"`・`prefetch: true`・`verify_source: "candidate"`・`code: "image"`）。
6. **先に見る**: A の `/status` の `candidate.state` と、V の `/status` の `release.state` が、どちらも `written`。どちらかが違えば確かめだけは呼ばず、理由を #1073 に書く。
7. **確かめだけを呼ぶ**（A の開始から 30 分以内）: 手順 5。
   - 合格: HTTP 409 で `stage: "dry_run"`・`error: "dry_run"`・`channel: "closed"`（開ける PR の後は `open`）、`plan.theme` がそのテーマ、`plan.changed` がそのテーマのファイルと集計 3 つだけ、`plan.behind_by` が 0、`plan.publisher` の 3 つが `null`。`ok: false` は正しい（確かめだけは成功と言わない）。
   - `error: "busy"` は、影の仕事が lease を持っているだけ。`plan.publisher.lease.until` の後にもう一度呼ぶ。
   - ほかの `error` は断りの名前。そのまま #1073 に書く（直して成功に見せない）。
8. **後の値を比べる**: `queue`・`alerts`・`pointer`・`cursor`・`daily_check.open_findings` と develop の先端が、4 で控えた値と同じ。違えば不合格（影のほかの仕事が動いた分は理由を書く）。`alerts` は新しい 20 件だけが返る。
9. **片付け（途中でやめたときも。この順で）**: 両方の slot を `stop` → `PIPELINE_ENABLED` を消す（逆にすると `stop` も 404）→ 1 分ほど待ち、両方の slot の `/status` が 404（消した直後は片方だけ 200 のことがある）、Container 0 台 → KV を `accepting=true` に戻す（下の手順 10 の 2 のコマンド）→ 60 秒以上待つ → `curl -sS "${W:?}/api/health" | jq .accepting` が `true` → **それを見てから**マージの停止を解く。`true` にならなければ解かず、KV を読み戻して直す。答えの JSON を #1073 に日本語の説明つきで書く（`before.json` は貼らない）。書いた後で消す: `[[ "${WORK:?}" == "$HOME"/paperpilot-ops/prod-* ]] && rm -rf -- "${WORK:?}"`。

## 運用: 最初の本番の公開（#1073、design 57 §19.8.6 の順 3）

書くのは Cloudflare、配るのは今まで通り GitHub の `pages.yml`（D-57-41 ★a）。Publisher が develop に App の commit を 1 つ足し、その push が `pages.yml` を起こす。

**【開】の印の手順は、prod の channel を開ける PR（#1082）が入って本番の Worker に出た後だけ動く。** その前と、閉じ直した後（下の「公開の入口を閉じる」）は、`apply: true` を送ると 409 `prod_channel_closed` で、外を 1 回も呼ばない。開くのはこの公開の仕事だけで、本番のロールバックの仕事・取り込み・作り直し・指し先の公開の読みは断ったまま（design 57 §19.8.11）。**戻すときは git（手順 8）**。手順 9（サイト全体の戻し）は本番で未確認の予備で、公開の前提ではない（オーナーの決定、2026-12-28）。

### 0. 前提（1 つでも欠けたら始めない）

- 練習 A（上）が合格している。
- **戻し方（手順 8）を先に読み、revert の PR をすぐ出せる人がその場にいる。** 練習 B は前提ではない（行わない。オーナーの決定、2026-12-28）。
- 【開】開ける PR が merge され、`( cd apps/api && pnpm exec wrangler deployments list )` に merge より後の版がある。
- その後で `pipeline-deploy.yml` を流して成功した。以後、公開が終わるまで develop に何も入れない（T = 配った image の commit = develop の先端）。
- `PUBLISHER_ENABLED=1`、`PUBLISHER_TOKEN` のヘッダーのファイルがある（上の「theme-build の影」の前提 5）。
- 本番の Worker に `PROD_RELEASES_BUCKET` が bind されている（上の「本番用の releases バケット」）。
- App が develop に fast-forward できる: `gh api repos/taichiiiiiiii/automatic-paper-search/rulesets/24866871 --jq '[.rules[].type]'` が `["deletion","non_fast_forward"]` だけ（2026-12-28 に確かめた。必須のレビューや必須の検査を足すと、App の push が断られる）。
- `GET /api/publisher/state` で `rollback_hold: false`、`rollbacks` が空、`unattributable`・`reverted_tips` の `prod` が無いか `null`、`queue` が空（前に #1073 へ書いた `rebuild` の行だけは残っていてよい。公開の依頼は止めない）。
- 最初に出すテーマをオーナーが決めた（公開データが 1 つ増える）。

**別名**: 仕事は、(1) develop にそのテーマのディレクトリがある、(2) `themes-manifest.json` に載っている、(3) `data/config/theme_aliases.json` の 1 つの項目が、公開済みテーマと同じものとして並べている、(4) つなげて書いた形・末尾の s だけの違い、のどれかなら断る（`theme_not_new`・`theme_alias_published`）。**このファイルは検索の言葉の一覧で、略称の台帳ではない**（NeRF・LoRA・RLHF などは載っていない）。だから、確かめだけの答えの `plan.published_themes` と出すテーマを、人が必ず見比べる。

### 1. 変数と作業用の置き場所

手順 1〜10 は、リポジトリの一番上の、同じ bash の端末で続けて流す（変数を使い続ける。zsh なら先に `bash` と打つ）。`parameter null or not set` か `STOP` が出たら、その先へ進まない。

次の `''` の中に値を入れてから流す。`H` = pipeline の Bearer のヘッダーのファイル、`PH` = `PUBLISHER_TOKEN` のヘッダーのファイル（どちらも `/` で始まる**絶対パス**）、`THEME` = 英語のテーマ名。最後に `ok` が出ること。

```bash
R=taichiiiiiiii/automatic-paper-search
W=https://paperpilot-themes.puuptdbkh082.workers.dev      # 本番の Worker
U=https://paperpilot-pipeline.puuptdbkh082.workers.dev    # pipeline の Worker
H='' PH=''
THEME=''
PUBLISH_OK=''     # 前の回の承認を残さない（手順 6 で打つ）
SLUG=$(THEME_INPUT="${THEME:?}" pnpm exec tsx apps/pipeline/src/lineage/theme/slugCli.ts)
N=$(date +%Y%m%d%H%M)   ARUN=theme-$N   VRUN=verify-$N   RID=prod-${SLUG:?}-$N
WORK="$HOME/paperpilot-ops/${RID:?}"; mkdir -p "$WORK" && chmod 700 "$WORK"     # リポジトリの外
# このテーマを公開した App の commit が、手順 4 で控えた T の後の develop にあるか（あれば 1 行、無ければ NONE。ほかの出方は「確かめられていない」）
mine() {
  local t o; t=$(cat "${WORK:?}/T")
  [[ "$t" =~ ^[0-9a-f]{40}$ ]] && [ -n "$SLUG" ] && git fetch -q origin || { echo "UNKNOWN: T, SLUG, fetch" >&2; return 1; }
  o=$(git log --format='%H %an %s' --fixed-strings --grep="data(publisher): publish $SLUG (" "$t..origin/develop") || return 1
  if [ -n "$o" ]; then echo "$o"; else echo "NONE after $t" >&2; fi
}
[[ "$H" == /* && "$PH" == /* && -r "$H" && -r "$PH" && -n "$SLUG" && "$WORK" == "$HOME/paperpilot-ops/prod-$SLUG-$N" ]] && echo ok || echo STOP
```

`RID`（依頼の id）は公開 1 件に 1 つ。**送り直すときは同じ `RID`、最初からやり直すときは新しい `N`**（手順 1 の `N=` から後の行を全部流し直し、`PUBLISH_OK=''` も流す。`WORK` も新しくなる）。

**答えや本文の JSON は全部 `$WORK` に書く。** リポジトリは公開で、`before.json` には DO の状態の全部が入る。リポジトリの中には置かない。

### 2. マージを止める窓を始める（☐ 承認）

A の開始から develop に commit が入るまでに develop が動くと、仕事は `not_fast_forward` で失敗する（develop は壊れない。A からやり直しになるだけ）。

1. develop へのマージを止める（手元の merge の列も、GitHub の画面からも）。**00:30 UTC（日本時間 9:30）をまたぐ時間には始めない**: 毎日の Cron が bot の仕事を起こし（月曜は feeds と conference-watch も）、見張りが `accepting:false` を問題として知らせる。
2. 訪問者の依頼を止める（承認が出たら `STOP_OK=` に続けて `$N` の数字を手で打ってから）: `[ "$STOP_OK" = "${N:?}" ] && pnpm --filter @paperpilot/api exec wrangler kv key put --namespace-id=3e11d3e73dae42a8b94f06a9fa9de19f accepting false --remote || echo STOP`（6.1）。60 秒以上待ち、`curl -sS "${W:?}/api/health" | jq .accepting` が `false`。**やめるときも必ず手順 10 で戻す。**
3. 自動の経路の依頼も動いていない（遮断器を開き、`show` の開いた行が 0。下の「新しいテーマの依頼を自動で Cloudflare に流す経路」の自動 6）。develop に書く workflow が動いていない: `gh run list -R "${R:?}" --status in_progress --limit 30` と `--status queued`・`--status pending`・`--status waiting` に、`theme-on-demand`・`regen-themes`・`regen-retry`・`theme-feeds`・`collect-*`・`conference-*` が無い。 定期実行がマージし得る 0:15・12:15・18:15（JST）の前後も避ける（動いても `not_fast_forward` で止まるだけ）。
4. `git fetch origin && T=$(git rev-parse origin/develop) && TREE=$(git rev-parse "$T^{tree}")`。**T が、最後の `pipeline-deploy` が配った commit と同じこと**（run の `headSha` ではなく、配った行を読む）。違えば配備からやり直す:
   ```bash
   DRUN=$(gh run list -R "${R:?}" --workflow pipeline-deploy.yml --event workflow_dispatch --status success --limit 1 --json databaseId --jq '.[0].databaseId')
   DEPLOYED=$(gh run view "${DRUN:?}" -R "${R:?}" --log | grep -oE 'live: version [^ ]+ = develop [0-9a-f]{40}' | tail -n 1 | grep -oE '[0-9a-f]{40}$')
   [ -n "$T" ] && [ "$T" = "$DEPLOYED" ] && echo same || echo "DIFFERENT: T=$T deployed=$DEPLOYED"
   ```

### 3. 前の値を控える

公開の前に 1 回だけ流す（公開の後に流し直すと、`BACK` が新しい版になる）。

- `curl -sS -H @"${PH:?}" "${W:?}/api/publisher/state" > "${WORK:?}/before.json"`
- 戻し先: `BACK=$(gh api "repos/${R:?}/deployments?environment=cloudflare-pages-production&per_page=1" --jq '.[0].sha')`。今の本番の commit。手順 7 で公開の前と比べるのに使う（予備の手順 9 を使うときは `target_sha` になる）。

### 4. A と V を起こす

`PIPELINE_ENABLED` を入れる。上の「有効にする」の **1 だけ**を流す（2 は流さない。2 の `T` は token で、ここの `T` は develop の sha。**`T` を入れ直さない**）。入れた直後は `/status` がまだ 404 のことがある。**両方の slot が 200 で `running: false` になるまで、10 秒ほどおいて次を流し直し**、そろってから start する:

```bash
for s in shadow-0 shadow-1; do curl -sS -w ' HTTP %{http_code}' -X POST "${U:?}/api/pipeline/status" -H @"${H:?}" -H 'content-type: application/json' -d "{\"slot\":\"$s\"}"; echo; done
```

続けて送る。配備の後の最初の start は、答えまで 10 秒以上かかることがある（練習 A では A 13 秒・V 8 秒）。**送り直さずに待つ。** 1 行目が T を `$WORK/T` に 1 回だけ控え、`mine` はこれを読む。**この後は `T=` の行を流し直さない**（公開の後だと T が App の commit を越え、`mine` が公開済みを `NONE` と言ってしまう）。`STOP` が出たら手順 2 の 4 からやり直す。

```bash
[ -e "${WORK:?}/T" ] || { [[ "$T" =~ ^[0-9a-f]{40}$ ]] && echo "$T" > "$WORK/T"; } || echo 'STOP: T is not a sha'
[ -s "${WORK:?}/T" ] && jq -n --arg r "$ARUN" --arg th "$THEME" --arg t "$(cat "$WORK/T")" --arg tr "$TREE" '{slot:"shadow-0",runId:$r,lane:"quick",
  args:["--theme",$th,"--depth","1","--seeds","5","--width","8","--since-year","2018","--llm-strict","ambiguous",
        "--primary-source","openalex","--auto-expand","--defer-sparse-expansion","--match-published"],
  features:{arxiv_html:"on",arxiv_html_max_fetches:10,crossref_references:"on",dblp_venues:"on",s2_descendant_search:"off"},
  gate:{mode:"candidate",tip:$t,tree:$tr}}' > "$WORK/a.json"
[ -s "${WORK:?}/T" ] && jq -n --arg r "$VRUN" --arg a "$ARUN" --arg t "$(cat "$WORK/T")" --arg tr "$TREE" '{slot:"shadow-1",runId:$r,lane:"background",args:[],
  gate:{mode:"verify",prefetch:true,verify_source:"candidate",tip:$t,tree:$tr,code:"image",verify_run:$a,verify_slot:"shadow-0"}}' > "$WORK/v.json"
[ -s "${WORK:?}/a.json" ] && curl -sS -X POST "${U:?}/api/pipeline/start" -H @"${H:?}" -H 'content-type: application/json' --data @"$WORK/a.json"
[ -s "${WORK:?}/v.json" ] && curl -sS -X POST "${U:?}/api/pipeline/start" -H @"${H:?}" -H 'content-type: application/json' --data @"$WORK/v.json"
```

- A の `lane` は必ず `quick`（ほかは `verify_lane_not_quick`）。A の `gate` に `code` は付けない。
- **時計は A の開始から 30 分**。過ぎると `verify_request_expired` で、新しい `N` で A からやり直す。
- 両方の `/status` を見て、A の `candidate.state` と V の `release.state` が `written` になるのを待つ。V の版の鍵を取る: `KEY=$(curl -sS -X POST "${U:?}/api/pipeline/status" -H @"${H:?}" -H 'content-type: application/json' -d '{"slot":"shadow-1"}' | jq -r '.release.key // empty')`（`releases/shadow/…json`）。

### 5. 確かめだけ

```bash
jq -n --arg id "${RID:?}" --arg s "${SLUG:?}" --arg v "${VRUN:?}" --arg k "${KEY:?}" \
  '{request_id:$id,request_slug:$s,slot:"shadow-1",run_id:$v,manifest_key:$k}' > "${WORK:?}/dry.json"
curl -sS --max-time 300 -X POST -H @"${PH:?}" -H 'content-type: application/json' "${W:?}/api/publisher-jobs/prod-publish" --data @"${WORK:?}/dry.json" | tee "$WORK/dry-answer.json"
```

答えまで約 10 秒かかる（練習 A の実測）。次の全部がそろったときだけ手順 5-2 へ進む:

- `error: "dry_run"`（妨げなし）。`channel` は開ける PR の前は `closed`、後は `open`。
- `error: "manifest_invalid"`（`detail` が `not this run's release`）は、`run_id` と版の鍵の組が違うという意味。`VRUN` と `KEY` が同じ V の run のものかを見て、`KEY` を取り直す。
- `plan.theme` が `$SLUG`、`plan.changed` がそのテーマのファイルと集計 3 つだけ、`plan.behind_by` が 0。
- `plan.theme_size` の論文と辺の数が、出してよい大きさ。
- `plan.published_themes` に、同じ分野の別の名前が無い（人が見る）。
- `plan.publisher` の `lease`・`unattributable_since`・`reverted_tip` が全部 `null`。

確かめだけが見ないもの: prod のバケットに書けるか、App が develop に書けるか、DO が登録と `prepare_commit` で見る規則の全部。合格でも `apply` の成功は約束しない。

### 5-2. 公開の前に全部のテストを流す（#1094。☐ 承認。公開リポジトリのブランチに中身が出る。手順 2 の承認と一緒に聞いてよい）

V のゲートが選ぶテストは一部だけで、本物の公開データを読むのに選ばれないものがある（`test/system/` は公開の後にも流れない）。そこで、V が作ったファイルを T に載せた使い捨てのブランチで `tests.yml` を手で流し、**成功したときだけ手順 6 へ進む**。develop・指し先・DO・prod のバケットには書かない。影のバケットは読むだけ。

- **影の版で通しの練習をした**（2026-12-30、公開なし、[run 52751573315](https://github.com/taichiiiiiiii/automatic-paper-search/actions/runs/52751573315)）。`tests` は 6 分 1 秒、A の開始から合格を確かめるまで 11 分 10 秒。期限は 30 分。
- **公開の前に、テーマの中身が公開リポジトリのブランチに出る。** 出るのは `plan.changed` のファイルだけ（数分後にサイトに出すのと同じもの）。公開をやめてブランチを消しても、commit の sha を知っている人は GitHub でしばらく読める。見せてはいけないテーマなら、この手順にも手順 6 にも進まない。
- この枝で PR を作らない。merge しない。`paperpilot-themes` の Preview Builds は off なので、この push で Cloudflare の build は始まらない（「theme-build の影」の前提 2）。

**(1) 関数を入れる。** 手順 6 の命令も `tested` と `in_time` を使う。端末を開き直したら、手順 1 の変数を同じ `N` で入れ直してから、これも流す。

```bash
TBR="pre-apply/${RID:?}"
# 期限（A の開始から 30 分）まで 2 分より長く残っているか
in_time() { jq -e '(.plan.expires_at | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) - now > 120' "${WORK:?}/dry-answer.json" > /dev/null; }
# run $1 が、このブランチで手で流した tests で、commit $2 を見て、全体も test も system も success か
tests_ok() {
  local o
  o=$(gh run view "${1:?}" -R "${R:?}" --json headSha,headBranch,event,workflowName,status,conclusion,jobs) || return 1
  jq -e --arg c "${2:?}" --arg b "${TBR:?}" '.headSha == $c and .headBranch == $b and .event == "workflow_dispatch" and .workflowName == "tests"
    and .status == "completed" and .conclusion == "success"
    and ([.jobs[] | select(.name == "test" or .name == "system") | [.name, .conclusion]] | sort) == [["system", "success"], ["test", "success"]]' <<< "$o" > /dev/null
}
# (4) が合格を書いた記録が、今の dry.json と同じ V の版のもので、その run が今も成功か
tested() {
  local r c
  jq -e --slurpfile d "${WORK:?}/dry.json" '.manifest_key == $d[0].manifest_key and .run_id == $d[0].run_id' "$WORK/tested.json" > /dev/null || return 1
  r=$(jq -er .run "$WORK/tested.json") && c=$(jq -er .commit "$WORK/tested.json") && tests_ok "$r" "$c"
}
```

**(2) 取り出して照合し、T の上の commit にして push する。** 手元の作業ツリーと今のブランチは変えない（別の index で commit を作る）。`ok` が出たときだけ (3) へ。

```bash
rm -f "${WORK:?}/tested.json" "$WORK/pushed.json" "$WORK/test-commit"
(
  set -euo pipefail
  export LC_ALL=C GIT_INDEX_FILE="$WORK/index"
  t=$(cat "$WORK/T"); m="$WORK/release.json"; mkdir -p "$WORK/obj"
  d=$(jq -ce '{manifest_key, run_id}' "$WORK/dry.json")     # 試す版。(4) はこの控えを使う
  get() { pnpm --filter @paperpilot/api exec wrangler r2 object get "paperpilot-pipeline-shadow/$1" --remote --file "$2" < /dev/null; }
  # 確かめだけの答えが、この V の、T の上の「妨げなし」か
  jq -e --arg t "$t" --argjson d "$d" '.error == "dry_run" and .plan.verify_run == $d.run_id
    and .plan.base_tip == $t and .plan.develop_tip == $t and (.plan.changed | length) > 0' "$WORK/dry-answer.json"
  jq -r '.plan.changed[]' "$WORK/dry-answer.json" | sort > "$WORK/changed"
  # 目録と、変わるファイルの中身。落としたバイトの blob の id が目録の git_blob と同じでなければ止まる
  get "$(jq -er .manifest_key <<< "$d")" "$m"
  jq -e --arg t "$t" '.schema == "paperpilot-release-v1" and .base_tip == $t' "$m"
  rm -f "$GIT_INDEX_FILE"; git read-tree "$t"
  while IFS= read -r p; do
    sha=$(jq -er --arg p "$p" '.files[$p].sha256' "$m"); want=$(jq -er --arg p "$p" '.files[$p].git_blob' "$m")
    get "objects/sha256/$sha" "$WORK/obj/$sha"
    got=$(git hash-object -w --no-filters "$WORK/obj/$sha")
    [ "$got" = "$want" ]
    git update-index --add --cacheinfo "100644,$got,$p"
  done < "$WORK/changed"
  tree=$(git write-tree)
  c=$(git commit-tree "$tree" -p "$t" -m "test: pre-apply check of $RID (do not merge)")
  # 親は T だけ。差分は plan.changed と完全に同じ。目録の全部のファイルが、同じ blob でこの commit にある
  [ "$(git rev-list --parents -n 1 "$c")" = "$c $t" ]
  git diff-tree -r --no-renames --name-only "$t" "$c" | sort > "$WORK/diff"
  cmp "$WORK/diff" "$WORK/changed"
  jq -r '.files | to_entries[] | "100644 blob \(.value.git_blob)\t\(.key)"' "$m" | sort > "$WORK/want-tree"
  git ls-tree -r "$c" | sort > "$WORK/have-tree"
  comm -23 "$WORK/want-tree" "$WORK/have-tree" > "$WORK/missing"
  [ ! -s "$WORK/missing" ]
  git push origin "$c:refs/heads/$TBR"
  jq -n --argjson d "$d" --arg c "$c" '$d + {commit: $c}' > "$WORK/pushed.json"
  echo "$c" > "$WORK/test-commit"
)
[ -s "$WORK/test-commit" ] && echo ok || echo 'STOP: 照合が合わないか、push できていない'
```

`STOP` なら (3) へ進まない。通信の失敗だけなら、もう一度流してよい（前の回が push まで済んでいたら断られるので、先に (5) でブランチを消す）。照合の不一致（`git_blob`・差分・親・目録）なら公開をやめ、手順 10 で片付けて #1073 に書く。

**(3) `tests.yml` を流して待つ。** 起動は 1 回だけ（同じブランチで 2 回流すと、前の run が取り消される）。

```bash
[ -s "${WORK:?}/test-commit" ] && gh workflow run tests.yml -R "${R:?}" --ref "${TBR:?}" || echo 'STOP: 起動していない'
```

```bash
# 10 秒ほど待ってから。run の番号が出なければ、もう一度流す
TRUN=$(gh run list -R "${R:?}" --workflow tests.yml --branch "${TBR:?}" --event workflow_dispatch --commit "$(cat "${WORK:?}/test-commit")" --limit 1 --json databaseId --jq '.[0].databaseId // empty'); echo "run: ${TRUN:?}"
# 終わるか、期限の 2 分前になるまで待つ
while : "${TRUN:?}" && in_time; do [ "$(gh run view "${TRUN:?}" -R "$R" --json status --jq .status)" = completed ] && break; sleep 20; done
```

**(4) 結果を確かめる。** run が見た commit（`headSha`）がブランチの先端と同じで、`test`・`system` とも `success` のときだけ、手順 6 が読む `tested.json` を書く。

```bash
TC=$(cat "${WORK:?}/test-commit")
if in_time && [ "$(git ls-remote origin "refs/heads/${TBR:?}" | cut -f1)" = "${TC:?}" ] && tests_ok "${TRUN:?}" "$TC"; then
  jq --argjson r "$TRUN" '. + {run: $r}' "$WORK/pushed.json" > "$WORK/tested.json" && echo ok
else echo 'STOP: apply しない'; fi
```

**(5) ブランチを消す。** `ok` でも、やめるときも。消しても run の記録は残り、手順 6 の確かめは動く。

```bash
git push origin --delete "${TBR:?}"
```

| (4) の結果 | すること |
|---|---|
| `ok` | (5) の後、手順 6 |
| `STOP` で、run は成功している（GitHub の読み取りの一時の失敗） | 期限の前なら、(4) をもう一度流す |
| `test` か `system` が落ちた | **`apply` しない。** (5) と手順 10 で片付け、ログの原因を PR で develop に入れて直す。`pipeline-deploy.yml` で配備し直し、新しい `N` で手順 1 から（T が変わるので、A も V もやり直し）。テーマの中身の側が悪いなら、そのテーマは出さない |
| run が取り消された・時間切れ・GitHub の側の故障 | **`apply` しない。** develop を直す必要は無い。(5) の後、新しい `N` で手順 1 から |
| A の開始から 30 分を過ぎた、または残り 2 分以下 | **`apply` しない**（送っても `verify_request_expired` で依頼が失敗し、知らせが 1 件出るだけ）。テストが後から成功しても、その版は使わない。(5) の後、新しい `N` で手順 1 から。2 回続けて間に合わなければ、手順 10 で片付けて #1094 に書く |

ここでやめても DO には何も残らない（確かめだけは依頼を記録しない）。

### 6. 【開】公開する（☐ 承認。ここで初めて develop と本番の記録に書く）

承認が出たら、`PUBLISH_OK=` に続けて `$SLUG` の値を手で打ってから流す。次のどれかなら、何も送らず `STOP` で終わる: 手順 5 の答えが `dry_run` でない、`$SLUG` を打っていない、**手順 5-2 のテストの成功を今確かめられない**（`tested`。記録が無い・別の版のもの・run が成功でない・GitHub を読めない）、最初に送る時点で期限まで 2 分以下（`in_time`）。**`apply: true` は、この命令のほかでは送らない。** 表の「同じ `apply.json` を送る」も、この命令をもう一度流す（2 回目からは期限を見ない。GitHub を読めずに `STOP` なら、60 秒待って流し直す）。

```bash
[ "$(jq -r .error "${WORK:?}/dry-answer.json")" = dry_run ] && [ "$PUBLISH_OK" = "${SLUG:?}" ] && tested && { [ -s "$WORK/apply.json" ] || in_time; } && jq '. + {apply:true}' "$WORK/dry.json" > "$WORK/apply.json" && curl -sS --max-time 300 -X POST -H @"${PH:?}" -H 'content-type: application/json' "${W:?}/api/publisher-jobs/prod-publish" --data @"$WORK/apply.json" | tee "$WORK/apply-answer.json" || echo 'STOP: 送っていない'
```

**公開できたのは HTTP 200 で `ok: true` のときだけ**（`commit_sha` = develop の新しい先端）。ほかの答えはこの表で決める。「何も起きなかった」と「公開した」を答えだけで取り違えないよう、迷ったら同じ本文を送り直す。同じ `RID` なら 2 回目の公開は起きない。

| 答え | 意味 | すること |
|---|---|---|
| 200 `ok: true` | develop に入り、公開済みになった | 手順 7 |
| 時間切れ・切断・503 `publisher_unavailable` | 進んだかどうか分からない | 60 秒待って**同じ `apply.json`** を送る |
| `item_outcome: "retry"` | 一時の失敗（GitHub の 5xx など）。3 回目で失敗になる | 同じ `apply.json` を送る |
| `item_outcome: "deferred"` | 待ち。理由は `error` と、`detail` のかっこの中（例 `github_401`） | かっこの中を直せるなら直し、60 秒待って同じ `apply.json` を送る |
| `busy`・`target_not_ready`・`target_missing`・`rollback_first` | 順番待ち（途中で止まった仕事の lease は最長 15 分） | 60 秒ごとに同じ `apply.json` を送る |
| `item_outcome` が `retry_…`・`deferred_…`・`failed_…`（後ろに符号。例 `failed_stale_lease`） | 仕事の終わりを DO が受け取らなかった。依頼が終わったかはまだ決まっていない（`failed_…` も失敗の確定ではない） | lease が切れるまで待ち（最長 15 分。その間は `busy`）、同じ `apply.json` を送る。次の答えで決める |
| `error: "already_published"`、`item_outcome: "published"`、`done_*` | 公開は済んでいる（前の回か自動の修復が終えた） | `mine` に App の commit が出るのを見て、手順 7 |
| `item_outcome: "failed"`・`request_already_failed` | この依頼は終わった。見張りの Issue に `prod_request_failed` が 1 件出る | **`mine` を流して決める**（develop の先端が T かどうかでは決めない。`not_fast_forward` では、ほかの人や bot の commit で動いている）。`NONE` なら公開されていない: `error` の理由を直し、新しい `N` で手順 1 から（develop が動いていたら配備から）。作者が App の commit が出たら、下の「develop に載ったのに公開済みでない」 |
| `prod_channel_closed` | 開ける PR がまだ本番に出ていないか、閉じ直した | 前提に戻る |
| 503 `prod_releases_unbound` | binding が無い。何も書いていない | binding を直して同じ `apply.json` を送る |

- 主な失敗の理由: `not_fast_forward`（窓の間に develop が動いた）、`verify_request_expired`（30 分を過ぎた）、`theme_not_new`・`theme_alias_published`（新しいテーマではない。`detail` が当たったテーマ）、`theme_suppressed`（公開を止めるテーマの一覧にある。`data/README.md`）、`theme_tree_unreadable`（目録・別名・止める一覧のファイルが読めない形。develop を直す）、`verify_*`（証の規則）。
- **前の `prod_request_failed` で動く前に**、後から公開されていないかを見る: `curl -sS -H @"$PH" $W/api/publisher/state | jq '.alerts[] | select(.kind == "request_published_after_failure")'` にその依頼の id があれば、後の版の切り替えで公開済みになっている（Issue の知らせは ack まで残り、変わったことは書かれない）。やり直さず、手順 7 で確かめてから ack する。`alerts` は新しい 20 件だけなので、無いときは `mine` も見る。
- 呼ぶのをやめても、公開待ちの依頼は 45 分で自動で失敗になる（`prod_request_failed`）。
- `apply` は 1 回ごとに、始めと終わりの 2 行を Worker の log に残す（`publisher prod-publish apply: …`。id・符号・commit だけ）。始めの行だけなら、途中で止まっている。

**`prod_commit_unresolved`（commit が develop に載ったか、45 分たっても分からない）**

**Issue を待たない。** Issue に出るのは次の 00:30 UTC の検査の後で、自動の修復が公開済みにできるのは、その版を作った `apply` から **2 時間まで**。`apply` が 200 で終わらなかった日は、その日のうちに自分で見る: `curl -sS -H @"$PH" $W/api/publisher/state | jq '.alerts[] | select(.kind | startswith("prod_commit"))'`。

1. **ack の前に、同じ `apply.json` をもう一度送る。** 仕事が develop を見に行き、行方を決めるのはこのときだけ。
2. 載っていれば `deferred` になり、5〜10 分で自動の修復が公開済みにする（間に合わせるには、`apply` から 1 時間 45 分までに送る）。もう一度送って `already_published` を見る。**2 時間を過ぎていれば修復は断り**（条件 9、`tip_too_old`）、`prod_commit_superseded` が出る。次の「develop に載ったのに公開済みでない」へ。載っていなければその版は捨てられ、30 分を過ぎているので依頼は `verify_request_expired` で失敗する（新しい `N` でやり直す）。
3. 答えが `request_already_failed` なら、次の本番の公開の仕事が片付ける。待たずに確かめるには、知らせの commit を `gh api repos/$R/compare/<sha>...develop --jq .status` で見る（`ahead` か `identical` なら載っている）。
4. 行方が決まってから ack する。ack は知らせを閉じるだけで、版は片付かない。

**develop に載ったのに公開済みでない（`prod_commit_superseded`・`ref_before_manifest`）**

App の commit は develop にあり、**`pages.yml` は配る**。Publisher の記録だけが未公開。自動の作り直しはまだ無い（rebuild の仕事が無い）。

1. `pages.yml` の run と、サイトのそのテーマのページを見る。
2. 中身がよければそのままでよい（同じテーマは `theme_not_new` になるので、もう一度は出せない）。悪ければ手順 8。
3. どちらにしたかを #1073 に書いてから ack する。

### 7. 【開】サイトに出たことを確かめる

1. **`X` = このテーマを公開した App の commit。戻すときに revert するのはこれなので、#1073 に書いておく。** `X=$(jq -r .commit_sha "$WORK/apply-answer.json")`（`already_published`・`done_*` などで `commit_sha` が無いときは `X=$(mine | cut -d' ' -f1)`。ちょうど 1 行のはず）。`gh api repos/$R/commits/$X --jq '[.parents[].sha], .author.login, [.files[].filename]'`: 親は T の 1 つ、作者は App、ファイルは `plan.changed` と同じ。
2. `gh run list -R "${R:?}" --workflow pages.yml --commit "${X:?}"`。**5 分たっても run が無ければ**手で出す: `gh workflow run pages.yml -R "${R:?}" --ref develop`（App の push が `pages.yml` を起こすのは、この最初の 1 件で初めて確かめる。起きなかったことは #1073 に書く）。
3. run が成功し、`https://paperpilot.pages.dev` の一覧とテーマのページにそのテーマが出て、本番の配備の記録（手順 3 の `BACK` の取り方）が `$X` か、`X` を含み配るファイルが同じ後の commit になる。
4. run が失敗したら、**まずどのジョブかを見る**（#1148）。`release / full-validation` だけが赤なら、テーマはもうサイトに出ていて、後から流した全テストが落ちた（`post-publish` の Issue が開く）: 原因を直すか、中身が悪ければ手順 8。直した版が全部の検査を通って公開されると、Issue は自動で閉じる（#1166）。`release / fast-publish` が配備した後に落ち、その後も落ちたときも、同じ Issue が開く（テーマはサイトに出ている可能性がある）。`release / publish` まで行かずに落ちたなら、本番は前の版のまま: ログの原因を直して `pages.yml` をもう一度流す。すぐ直せなければ手順 8 で develop から外す（develop に残すと次の release で出る）。

### 8. 戻す（git が先。テーマを develop から外し、いつもの `pages.yml` で出し直す）

最初に使う戻し方はこれ（オーナーの決定、2026-12-28、#1082）。**先に自動 11 の (1)（`fresh_drop`）を流す。** develop の履歴は書き換えない（force push しない）。人の PR を 1 本 merge すると、その push が `pages.yml` を起こし、テーマの無いサイトが出る。Publisher は消せない（D-57-15）ので、消すのは人の PR だけ。

**止める窓をまだ解いていなければ、解かずにこの PR だけを merge する。** 解いた後なら、先に手順 2 の 2 で訪問者の依頼を止める（理由は 8-4 の表の「取り下げの途中の依頼」）。

#### 8-1. X を決め、どちらで外すかを決める

revert するのは **App の commit `X` 1 つだけ**（手順 7 の 1）。`X` の親は T の 1 つなので `-m` は要らない。開ける PR（#1084）の merge を revert しても、出たテーマは外れない（公開の入口が閉じるだけ）。別の端末で始めるときは `R`・`W`・`SLUG`・`X` を手で入れる。

```bash
AGG=(data/published/themes/themes-manifest.json data/published/themes/_quality.json data/published/lineage-quality-v1.json)
if : "${SLUG:?}" && [[ "${X:?}" =~ ^[0-9a-f]{40}$ ]] && git fetch -q origin && git merge-base --is-ancestor "$X" origin/develop; then
  git show --stat --format='%H%n親 %P%n%an%n%s' "$X"
  git diff --quiet "$X" origin/develop -- "data/published/themes/$SLUG" "${AGG[@]}"
  case $? in 0) echo '8-2a: revert';; 1) echo '8-2b: 取り下げのかたまり';; *) echo STOP;; esac
else echo STOP; fi
```

出た commit が、親が 1 つ、題が `data(publisher): publish <SLUG> (…)`、ファイルがそのテーマと集計 3 つだけなこと。違えば止まる。

- **`8-2a`**: `X` の後、そのテーマも集計 3 つも変わっていない。`X` を revert すれば、集計も公開の前のバイトにちょうど戻る。
- **`8-2b`**: `X` の後に、別のテーマの公開・作り直し・週次の feeds などが同じファイルを変えた。**revert は使わない。** 集計は全部のテーマを 1 つにまとめたファイルなので、ぶつかる。過去の記録で確かめると、テーマを初めて足した commit 13 個と、その後に集計を変えた commit の組 621 通りの全部で、revert は `lineage-quality-v1.json` でぶつかった。手でつなぐと、集計が中身と合わなくなる。

#### 8-2a. revert する

かっこごと流す。どれか 1 つでも失敗すれば `STOPPED` が出る（行の終わりの `&&` を消さない）。

```bash
( : "${SLUG:?}" "${X:?}" && [ "${#AGG[@]}" -eq 3 ] &&
[ -z "$(git status --porcelain)" ] &&
git fetch origin &&
git diff --quiet "$X" origin/develop -- "data/published/themes/${SLUG:?}" "${AGG[@]}" &&
git switch -c "takedown/${SLUG:?}" origin/develop &&
git revert --no-commit "$X" &&
git diff --cached --quiet "$X^" -- "data/published/themes/${SLUG:?}" "${AGG[@]}" &&
[ ! -e "data/published/themes/${SLUG:?}" ] &&
git diff --cached --stat origin/develop &&
echo ready ) || echo "STOPPED: commit しない"
```

`ready` が出て、一覧がそのテーマのディレクトリと集計 3 つだけなら `git commit -m "data(themes): ${SLUG:?} を取り下げる（${X:?} を revert）"`。**`git revert` が作る題のままにしない**: 元の題が中に残り、`mine` が revert の commit も公開の commit として数える。

ぶつかった・`STOPPED` が出たら、手でつながず `git revert --abort` でやめ、develop に戻って `git branch -D "takedown/${SLUG:?}"` で枝を消してから 8-2b（どれも、できていなければエラーになるだけ）。

#### 8-2b. 取り下げのかたまり（後から集計が変わったとき）

テーマのディレクトリを消し、集計 3 つを今の develop から作り直す。後から来たほかの変更は残る。`8-2a` と判定されたときに使ってもよい。

かっこごと流す。どれか 1 つでも失敗すれば、その先は動かず `STOPPED` が出る（行の終わりの `&&` を消さない）。`SLUG` が空か、作業中の変更があるか、枝が `takedown/…` でなければ、何も消さない。

```bash
( : "${SLUG:?}" &&
[ -z "$(git status --porcelain)" ] &&
git fetch origin &&
git switch -c "takedown/${SLUG:?}" origin/develop &&
[ "$(git branch --show-current)" = "takedown/${SLUG:?}" ] && git rm -r -- "data/published/themes/${SLUG:?}" &&
AS_OF=$(date -u +%Y-%m-%dT%H:%M:%SZ) &&
pnpm exec tsx apps/pipeline/src/lineage/theme/generateThemesManifestCli.ts --themes-dir data/published/themes &&
pnpm exec tsx apps/pipeline/src/lineage/theme/computeThemeQualityCli.ts --now "$AS_OF" &&
pnpm exec tsx apps/pipeline/src/lineage/quality/buildLineageQualityCli.ts --as-of "$AS_OF" &&
git add data/published &&
git status --short &&
git diff --cached --stat origin/develop &&
echo ready ) || echo "STOPPED: commit しない"
```

一覧は、そのテーマのディレクトリと集計 3 つだけで、`??` の行が無いこと。

`ready` が出て、一覧が合っていれば `git commit -m "data(themes): ${SLUG:?} を取り下げる"`。

そのテーマを公開の後で監査済みにしていたら、`data/config/lineage-audit-fixtures-v1.json` の項目も同じ PR で外す（D-57-15。残すと Container の取り込みのゲートが止める）。

#### 8-3. merge して、出し直しを確かめる

1. `git push -u origin "takedown/${SLUG:?}"` して develop への PR を作り、CI の成功を待つ。
2. **merge の直前に 2 つ見る。** (a) `theme-on-demand`・`regen-themes`・`regen-retry`・`theme-feeds` が動いていない（手順 2 の 3 の見方）。取り下げの前に始まった**同じテーマ**の生成は、終わるとそのテーマを develop に戻す。(b) `git fetch origin && git diff --quiet "origin/takedown/${SLUG:?}...origin/develop" -- "data/published/themes/${SLUG:?}" "${AGG[@]}" && echo ok || echo STOP` が `ok`。`STOP` なら、PR の後に集計が変わった。枝を消して 8-1 からやり直す。
3. 人が merge する（`gh pr merge <番号> -R "${R:?}" --merge --match-head-commit <PR の先端の sha>`）。ぶつかりを自動でつなぐ道具は使わない。
4. merge の commit を `M` に入れ（`M=$(gh pr view <番号> -R "${R:?}" --json mergeCommit --jq .mergeCommit.oid)`）、`gh run list -R "${R:?}" --workflow pages.yml --commit "${M:?}"` で run を見る。**5 分たっても無いか、失敗したら** `gh workflow run pages.yml -R "${R:?}" --ref develop`（失敗なら先にログの原因を直す）。新しい push の run に置き換わって取り消されたときは、その新しい run でよい（中に `M` を含む）。
5. 出たことを見る:
   - `curl -s https://paperpilot.pages.dev/_paperpilot-deployment.json` の `source_sha` が `M`（か、`M` を含む後の commit）。
   - `curl -s -o /dev/null -w '%{http_code}\n' "https://paperpilot.pages.dev/themes/${SLUG:?}/lineage.json"` が `404`。
   - `curl -s https://paperpilot.pages.dev/themes/themes-manifest.json | jq -r '.[].slug'` にそのテーマが無く、ほかのテーマは全部ある。
   - **`/themes/?theme=<SLUG>` は 404 にならない**（全部のテーマで 1 枚のページ）。ブラウザで開き、「存在しません」の知らせが出ること。
6. 配備の記録（手順 3 の `BACK` の取り方）が `M` になってから、訪問者の依頼を戻す（手順 10 の 2）。削除・訂正の依頼なら `docs/policy/takedown.md` の記録も書く。#1073 に `X`・`M`・時刻を書く。

**時間の見込み**: PR の CI が約 15〜21 分（いちばん長い webkit の e2e の、12-28 の成功 7 回が 873〜1,221 秒）と、merge の後の `pages.yml` が約 6〜8 分（12-23〜28 の develop の push 25 回が 350〜500 秒、中央値 413 秒）。足して**おおよそ 20〜30 分**と、人が PR を作って merge する時間。別々の記録を足した見込みで、取り下げを通しで測ったものではない。webkit は GitHub の側の時間切れでやり直しになることがあり、その分延びる。それまでテーマは見えたまま。

#### 8-4. 戻すときに起きること（コードを読んで確かめた。今の公開の形でテーマを外した記録はまだ無い）

| 所 | どうなるか | すること |
|---|---|---|
| `pages.yml` が起きるか | 起きる。`data/published/**` の develop への push が条件で、人の PR の merge の push で起きた記録がある（例: #1083 の merge → run 52306913931）。bot が `GITHUB_TOKEN` で merge すると起きない | 人が merge する |
| `pages.yml` の検査・known-good | 止めない。人の merge の push は全部の検査の道だけを使い、known-good との差（data-only）を見ない（差を見るのは App の push だけ。#1148。取り下げが記録される前に App の push が来ても、間に人がデータを変えた commit があるので全部の検査の道になる）。テーマが減ったことを断る検査は見つからなかった | 無し |
| **取り下げの途中の依頼** | **止まる所。** `theme-on-demand` の公開（data-only）は、最後に**記録された**本番の版と比べ、テーマが消えていれば `a data-only release must not delete a theme` で失敗する。取り下げの merge から `pages.yml` の記録が済むまでの間、**関係の無いテーマの依頼も失敗しうる**。`pages.yml` が失敗したままなら、直るまで続く。develop は壊れない | 記録が済むまで `accepting=false`。失敗した依頼は頼み直す |
| **同じテーマの依頼** | **消すだけでは止まらない。** Worker は develop の一覧に無いテーマを「新しい」とみなすので、だれかが頼めばまた作られ、公開される（GitHub の経路でも Cloudflare の経路でも） | 出し直さないテーマなら、同じ PR で止める一覧（`data/config/theme_suppressions.json`）に載せる。手順は「新しいテーマの依頼を自動で Cloudflare に流す経路」の自動 10 |
| 見張り: テーマの数 | 次の 00:30 UTC に `themes:drop:…` を 1 回知らせることがある（前の日の検査がそのテーマを数えていたとき）。次の日からは新しい数が基準 | 意図した取り下げなら無し。減った数が取り下げた数より多ければ別の問題 |
| 見張り: 本番の遅れ | merge から 60 分たっても出ていなければ `prod-lag:…` | 手順 4 の手での `pages.yml` |
| Publisher の毎日の検査 | 新しい行は出ない見込み。調べるのは App の commit と台帳にある commit だけで、人の revert は対象外。`X` は develop の履歴に残る（force push なら `develop_rewritten` が出る） | 無し |
| Publisher の記録 | **`X` は公開済みのまま**で、`pointer.prod` もテーマのある版を指したまま。この段の読者は Pages だけを見るので影響は無い。`X` を DO がまだ知らないうちに外しても、後で自動の修復が公開済みにすることがある（サイトには出ない） | #1073 に「記録は公開済み、develop からは外した」と書く。**R2 から配る段（design 57 §19.8.7）の前に、指し先を今の develop に合わせる** |
| 次の公開 | 別のテーマも同じテーマも出せる見込み。新しいテーマかどうかは develop の木で見る。`X` は履歴に残るので、版の順番の検査も通る | 同じテーマを出し直すときは、新しい `N` で手順 1 から |
| 古い写し | 配備ごとの URL（`https://<配備の id の頭>.paperpilot.pages.dev`）と、公開リポジトリの履歴には残る | 権利・個人情報が理由なら、git の取り下げだけでは足りない。オーナーに知らせ、古い配備の削除を別に決める |

### 9. 【予備。本番で未確認】サイト全体を前の版に戻す（☐ 承認）

**先に手順 8 を使う。** これは git の道が使えないとき（例: `pages.yml` が直せず、悪い版が出たまま）の予備。`pages-rollback.yml` が前の版を「成功した配備が無い」と断る問題は直した（#1078）が、**本番で動かしたことは一度も無い**。動かす練習は行わないと決めた（オーナーの決定、2026-12-28）ので、使えば初めての実行になる。

1. develop を止めたままにする（窓を解かない）。**戻した後は、まず develop を直すか公開を止める**: 次の自動の公開が、知らせなしに最新の版へ戻す（Issue #1079）。
2. 戻し先を上の「予備を使う手順」の 1〜3 で確かめる（読むだけ）。承認が出たら、`ROLLBACK_OK=` に続けて `BACK` の sha を手で打ってから: `[ "$ROLLBACK_OK" = "${BACK:?}" ] && gh workflow run pages-rollback.yml -R "${R:?}" --ref develop -f target_sha="${BACK:?}" -f confirm=ROLLBACK && ROLLBACK_OK='' || echo STOP`（上の「予備: Pages のロールバック」。赤くなったら「戻すときに止まりうる所」）。
3. 手順 8 の PR で develop からテーマを外し、merge の後に `pages.yml` が成功したことを見る。起きなければ `gh workflow run pages.yml -R "${R:?}" --ref develop`。

prod のロールバックの仕事（`/api/publisher/rollback` の `channel: "prod"`）は、開ける PR の後も使えない（断ったまま）。

### 公開の入口を閉じる（1 手。どちらか）

| 閉じ方 | 効くまで | 止まるもの | 向くとき |
|---|---|---|---|
| **急ぐとき**: `PUBLISHER_ENABLED` を外す（下のコマンド） | 配備を待たない（見込み 1 分以内） | 公開の入口に加えて、影の仕事・取り込みの影・**毎日の検査と見張りの Issue の Publisher の行** も止まる。`/api/publisher-jobs/prod-publish` は 404 | 何かおかしい。まず止める |
| **落ち着いて**: 開ける PR（#1084）の merge を `git revert -m 1 <merge の sha>` で戻す PR を merge する。この runbook は戻さない（この表が消えるため）。次に Container で確かめる前に `pipeline-deploy.yml` を流す | CI と Worker の配備が終わるまで | 公開の仕事だけ。`apply` は 409 `prod_channel_closed`、確かめだけは動く。影と見張りはそのまま | 公開をしばらくやめる |

```bash
# 急ぐとき（リポジトリの一番上で）
( cd apps/api && printf 'y\n' | pnpm exec wrangler secret delete PUBLISHER_ENABLED --name paperpilot-themes )
```

急いで止めた後に、revert を入れてから `PUBLISHER_ENABLED` を `1` に戻すと、見張りだけが戻る。どちらも、サイトに出ているもの・develop に入った commit は変えない（出たテーマを外すのは手順 8）。**閉じても DO の 5 分ごとの alarm は動く**ので、途中の依頼は次のように終わる（テスト `prodPublishRoute1073.test.ts` の `closed in the middle of a request`）:

| 閉じた時の状態 | develop | 閉じた後 | 運用者がすること |
|---|---|---|---|
| 依頼を送る前 | 動いていない | 何も始まらない | 無し |
| 依頼を記録した・版を登録した（develop の更新の前） | 動いていない | 45 分で自動で失敗、`prod_request_failed` が 1 件（`PUBLISHER_ENABLED` を外している間は Issue に出ず、戻した後に出る） | ack だけ |
| **develop を更新したが、DO がまだ知らない** | **載っていることがある** | 閉じている間は**だれも確かめない**。45 分で `prod_commit_unresolved`。失敗にも公開済みにもならない | `mine` で載っているかを見る。載っていれば `pages.yml` が配るので、要らなければ手順 8。`apply` から 1 時間 45 分以内に開け直せるなら、同じ `apply.json` を送れば自動の修復が公開済みにする。過ぎたら DO の行はそのままにし、`$WORK` を残して結果を #1073 に書く（次の本番の公開の依頼が行を片付ける）。**`PUBLISHER_ENABLED` を消して閉じた間は、`state` も見張りの Issue もこれを知らせない**ので、`mine` だけで判断し、戻した後に ack する |
| develop に載り、DO も知っている（切り替えの前） | 載っている | 5〜10 分で自動の修復が公開済みにする | 要らなければ手順 8 |
| 切り替えの後 | 載っている | 公開済み。item は自動で閉じる | 要らなければ手順 8 |
| 仕事が動いている最中 | — | 始まった 1 件は最後まで進むか、上のどれかの形で止まる。次は始まらない | 上の行で決める |

### 10. 片付け（公開しても、やめても）

0. 手順 5-2 の使い捨てブランチが残っていない: `git ls-remote --heads origin 'pre-apply/*'` が空。残っていれば手順 5-2 の (5)。
1. 両方の slot を `stop` し（上の「状態を見る・止める」）、**その後で** `PIPELINE_ENABLED` を消す。消した直後は片方の slot だけ 200 のことがあるので、1 分ほど待ち、**両方の slot** の `/status` が 404 になるのを見る。Container 0 台。
2. `pnpm --filter @paperpilot/api exec wrangler kv key put --namespace-id=3e11d3e73dae42a8b94f06a9fa9de19f accepting true --remote` → 60 秒以上待つ → `curl -sS "${W:?}/api/health" | jq .accepting` が `true` → **それを見てから**マージの停止を解く。
   - 自動の経路を使っていたなら（手順 2 の 3 で遮断器を開いた）、`show` の開いた行と `stuck` が 0 なのを見て、自動 7 の「閉じる」で遮断器を閉じる。
3. `GET /api/publisher/state` を `$WORK/before.json` と比べる。公開したときは `pointer.prod` と `cursor.prod` が進み、`queue` が空（答えの `queue` の行に channel は出ない）。修復が断ったときは `rebuild` の行が残る（流す仕事がまだ無い）ので、#1073 に書く。
4. 次の日の 00:30 UTC の後、見張りの Issue #1004 に新しい行が無いこと。あれば上の表で片付けてから ack する。
5. 時刻（A の開始・V の判定・`apply` の答え・サイトに出た時刻）と答えの JSON を #1073 に日本語で書く（`before.json` は貼らない）。`$WORK` は、版の行方が決まり 4 も済んでから消す（送り直しに `apply.json` が要る）: `[[ "${WORK:?}" == "$HOME"/paperpilot-ops/prod-* ]] && rm -rf -- "${WORK:?}"`。

## 運用: 新しいテーマの依頼を自動で Cloudflare に流す経路（#1108、design 57 §19.9）

訪問者の依頼を、人の手なしで Cloudflare で作って公開まで進める経路。**2026-12-31 23:34 JST から、新しいテーマの依頼は全部この経路で作る（鍵は `cloudflare`）。鍵が無い・読めない・形が違うときは GitHub（`theme-on-demand.yml`）で作る。** 失敗したときの引き継ぎ・公開の後の拡張版・サイトへの配信（`pages.yml`）は GitHub のまま。配信は、最後の公開の後の merge が文書と `apps/api/test`・`apps/pipeline/test` だけなら約 95 秒の見込み（#1148・#1166。それまでは約 500 秒。本番での 1 回目は未確認）。**それ以外のコードを merge して `pages.yml` が動かなかったときは、`gh workflow run pages.yml --ref develop` を 1 回流して成功を待つと、次の依頼から速い道になる。** #1148 の前の実測は、依頼から見えるまで 12〜15 分（`canary` の 3 件で、人の待ちを除いて 13 分 7 秒・14 分 49 秒・11 分 47 秒、切り替え後の最初の 1 件で 13 分 22 秒。GitHub の経路は、新しい分野の最近の 2 件で 10 分 57 秒と 11 分 30 秒）。

☐ はオーナーの承認が要る操作。順番は、自動 1（確かめ）→ 自動 2（戻す練習）→ 自動 3（`canary` 3 件）→ 自動 4（全部に開く）→ 自動 5（最初の 1 週間）。自動 4 まで済み（2026-12-31）。おかしいと思ったら、まず**自動 6 の 1（遮断器を開く）**。ただし、出してはいけないテーマは遮断器では止まらない（GitHub が作る）。自動 3 の終わりの「やめる」へ。「手順 N」は上の「最初の本番の公開」の番号、「自動 N」はこの節の番号。

### 自動 0. 部品と、止める手段

| 部品 | 何か |
|---|---|
| 鍵 `theme_route`（KV `CONFIG_KV`） | 行き先。下の 4 つの形だけが有効で、無い・読めない・形が違うときは `github` と読む |
| 台帳（`QuotaCounter` の DO） | 依頼 1 件に 1 行。`accepted → building → verified → applying → committed → visible`。公開の前に失敗したら `github:pending → github:sent` |
| 遮断器（同じ DO） | 開いている間、新しい依頼は GitHub へ行く。自動で開くことがある。**閉じるのは運用者だけ** |
| Workflow `paperpilot-theme-route` | 1 件を最後まで進める。instance の id は `request_id` |
| 見回り（Cron `*/5 * * * *`） | 10 分のあいだ動きの無い行を引き取り、GitHub へ渡すか、続きを進める。開いた遮断器を知らせる |
| 上限 | Cloudflare で同時に 1 件、台帳で 1 日 10 件・1 か月 10 件（UTC、#1184 で 100 から下げた）。pipeline の側でも 1 日 10 組（練習も数える）。超えた分は断らずに GitHub へ流す |

| 鍵の値（1 文字でも余分な欄があると `github` と読む） | 意味 |
|---|---|
| `{"v":1,"mode":"github"}` | 全部 GitHub |
| `{"v":1,"mode":"canary","slugs":["<slug>"],"hold":true}` | 書いた slug（1〜10 件、完全一致）だけ Cloudflare。`verified` で止まり、人が放すまで公開しない（`hold` を省いても同じ） |
| `{"v":1,"mode":"canary","slugs":["<slug>"],"hold":false}` | 同じ。ただし待たずに公開まで進む |
| `{"v":1,"mode":"cloudflare"}` | 新しいテーマの依頼の全部。待たない |

行き先は受付で 1 回だけ決まる。**鍵を戻しても、動いている依頼は止まらない。**

| 止める手段 | 効くまで | 止まるもの | 止まらないもの |
|---|---|---|---|
| **遮断器を開く** | 次の依頼からすぐ。動いている依頼は次の見回し（10〜20 秒おき） | 新しい依頼と、`verified` までの依頼（どちらも GitHub へ渡る） | `applying` から後。そのまま公開まで進む |
| `theme_route` を `github` に | 60 秒以上（場所によって遅れる） | 新しい依頼だけ | 動いている依頼 |
| Worker の `PUBLISHER_ENABLED` を消す | 最長 5 分と考える（練習では約 20 秒、1 回だけの実測） | Cloudflare からの公開の全部（運用者の公開・影の仕事・Publisher の毎日の検査も）。DO が、依頼の記録・引き受け・develop の更新の直前に見る | develop の更新を始めた依頼、**GitHub の経路の公開**。`applying` で待った依頼は 30 分で「止まった」印。更新の直前で止まった依頼は GitHub へ渡るので、**テーマは GitHub から出ることがある** |
| KV `accepting=false` | 60 秒以上 | 両方の経路の受付 | 動いている依頼 |
| pipeline の `PIPELINE_ENABLED` を消す | — | **この経路では何も止まらない。** 運用者の HTTP の入口（`/api/pipeline/*`）だけの鍵で、普段は消えている | 自動の経路の Container。止めるのは遮断器（1 回の上限は 14 分） |

**いつも守ること**

- **運用者の Container の作業（影の run・練習・手順 1〜10）と、この経路は、同じ 2 つの口と develop を使う。** 作業の前に遮断器を開き、開いた行が 0 になってから始める。終わったら閉じる。
- **本番の Worker を `wrangler rollback` で戻さない。** #1117（Cron の守り）より前の版は、5 分ごとの Cron で毎日の仕事を動かす。#1118 より前の版は、訪問者の行を引き取らない。戻すのは revert の PR で、開いた行が 0 になってから（自動 6）。
- **ずれの集合（`apps/pipeline/src/release/gate/drift-set-v1.json` の `files`。`apps/api/src/publisher/rules.ts`・`apps/api/src/durable/publisher-object.ts`・`apps/pipeline/src/release/promote.ts` など）を変えた merge の後は、Container を配備する。** それまでの依頼は `image_stale` で GitHub へ行く（害は無い）。
- **配備の前の develop の先端（T）で始めた run は使えない。** 続きから公開しようとせず、新しい依頼・新しい `N` で最初からやり直す。

### 変数と関数

自動 1〜11 で使う。リポジトリの一番上で、**bash の端末**で続けて流す（zsh なら先に `bash` と打つ。手順 5-2 を使うため）。端末を開き直したら、ここから流し直す。`canary` の途中なら、続けて `SLUG`・`RID` を入れ直し、自動 3 の (2) の 2 つ目のかたまり、手順 5-2 の (1)、自動 3 の (4) の `in_time` をこの順で流す。

`PT` = `PUBLISHER_TOKEN` の控えのファイル、`PH` = これから作るヘッダーのファイル（どちらも `/` で始まる絶対パス、リポジトリの外）。トークンは画面にもコマンドの行にも出さない。`PH` がもうあれば、作る行は飛ばしてよい。

```bash
PT='' PH=''
```

```bash
R=taichiiiiiiii/automatic-paper-search
W=https://paperpilot-themes.puuptdbkh082.workers.dev
NS=3e11d3e73dae42a8b94f06a9fa9de19f
ROUTE_OK='' RELEASE_OK='' CLOSE_OK='' UPDATE_OK=''
( umask 077 && : "${PT:?}" "${PH:?}" && [ -s "$PT" ] && [ ! -e "$PH" ] && printf 'Authorization: Bearer %s\n' "$(tr -d '\r\n' < "$PT")" > "$PH" ) && echo ok || echo STOP
```

```bash
rget() { : "${W:?}" "${PH:?}" "${1:?}" && curl -sS --max-time 60 -H @"$PH" "$W/api/theme-route/$1"; }
rpost() { : "${W:?}" "${PH:?}" "${1:?}" && curl -sS --max-time 120 -X POST -H @"$PH" -H 'content-type: application/json' --data-binary @- "$W/api/theme-route/$1"; }
show() { rget state | jq 'if .ok then {breaker: .breaker.state, seq: .breaker.seq, why: .breaker.reason, alert_due, usage, outcomes, github_requests,
  rows: [.rows[] | {slug, request_id, state, epoch, hold, open: (.expiresAt == null), stuck: .stuck.reason, handoff: .handoff.reason, detail: .handoff.detail,
    rehearsal: (.rehearsal == true), silent_min: ((now - .heartbeat_at / 1000) / 60 | floor)}]} else . end'; }
health() { : "${W:?}" && curl -sS --max-time 30 "$W/api/health" | jq .; }
pair() { rget "rehearsal/status?request_id=rehearsal-$(uuidgen | tr 'A-F' 'a-f')" | jq '.pair | {ok, image_commit, pairs_today, pairs_per_day, a_busy: .a.busy, v_busy: .v.busy}'; }
route_put() { : "${NS:?}" "${1:?}" && pnpm --filter @paperpilot/api exec wrangler kv key put --namespace-id="$NS" theme_route "$1" --remote && pnpm --filter @paperpilot/api exec wrangler kv key get --namespace-id="$NS" theme_route --remote --text; }
accept_put() { [[ "${1:-}" == true || "${1:-}" == false ]] && pnpm --filter @paperpilot/api exec wrangler kv key put --namespace-id="${NS:?}" accepting "$1" --remote && pnpm --filter @paperpilot/api exec wrangler kv key get --namespace-id="$NS" accepting --remote --text; }
```

- `show` は台帳と遮断器を見る（`GET /api/theme-route/state`）。`open: true` が開いた行。終わった行は 50 分で消えるので、記録は早めに取る。`{"ok":false,"error":"unauthorized"}` ならヘッダーが違う。`jq: parse error` なら JSON でない答え（`Not Found` など）。`PUBLISHER_TOKEN` が無いか、その入口がまだ配られていない。この route は `PUBLISHER_ENABLED` を消しても動く。
- `pair` は Container の 2 つの口と image を見るだけ（何も起こさない）。全部の欄が `null` なら pipeline の Worker とつながっていない。`ok: false` なら読めていない。
- `accept_put true`・`accept_put false` は受付（KV `accepting`、6.1）を変えて読み戻す。60 秒以上待ち、`health` の `accepting` で見る。
- `state` の答えには slug が入る。公開の Issue に貼る前に見る。
- 全部終わったら、ヘッダーのファイルを消す: `: "${PH:?}" && rm -f -- "$PH"`。

### 自動 1. 始める前の確かめ

1 つでも欠けたら始めない。

1. #1108 の PR が全部 merge され、`( cd apps/api && pnpm exec wrangler deployments list --name paperpilot-themes )` に最後の merge より後の版がある。`( cd apps/api && pnpm exec wrangler workflows list )` に `paperpilot-theme-route` がある。
2. `health` が `accepting: true`・`dispatch_mode: "live"`・`pat_configured: true`・`theme_route: "github"`・`theme_route_key: "missing"`（前に `github` を書いていれば `valid`。全部に開いている間は `cloudflare`・`valid`）。`invalid` なら鍵の形が違う。`unreadable` なら KV が読めていない。
3. ☐ develop への merge を止め、Container を配備する: `gh workflow run pipeline-deploy.yml -R "${R:?}" --ref develop -f sync_secrets=false`。成功の後、`pair` の `image_commit` が `git ls-remote origin refs/heads/develop` と同じ、`a_busy`・`v_busy` が `false`。
4. `show` で遮断器が `closed`、`alert_due` が `false`、開いた行が 0。
5. 次で `rollback_hold: false`、`rollbacks`・`queue`・`open_findings` が空、`unattributable`・`reverted_tips` の `prod` が無いか `null`。`jq: parse error` なら `PUBLISHER_ENABLED` か `PUBLISHER_TOKEN` が無い。**開いた知らせは `daily_check.open_findings` で見る**（`publisher-daily:<種類>:…` の一覧。確かめて ack するまで残る。ack は上の「Publisher の毎日の検査」）。`alerts` は新しい 20 件の記録で、閉じても消えない。
   `curl -sS -H @"${PH:?}" "${W:?}/api/publisher/state" | jq '{rollback_hold, rollbacks, queue, unattributable, reverted_tips, open_findings: .daily_check.open_findings}'`
6. `GH_DISPATCH_PAT` の確かめ（下の「PAT の確かめ」）が合格。
7. `gh run list -R "${R:?}" --workflow theme-on-demand.yml --limit 10` に、動いている run が無い（`new_only` の無い run は、後から来た同じテーマを作り直して公開しうる）。
8. ☐ 公開しない練習を 1 回。まだ公開していないテーマの名前を `THEME` に入れて流す:

```bash
: "${THEME:?}" && jq -n --arg t "$THEME" '{theme: $t}' | rpost rehearsal/start
```

答えの `request_id`（`rehearsal-…`）を `RID` に入れ、5 分ほど待って見る。`result.outcome` が `would_publish` なら合格。`would_hand_over` なら `reason` を自動 7 の「渡した理由」で見る。`would_refuse` なら、もうある・別の名前である・止める一覧にあるテーマなので、別のテーマにする。

```bash
: "${RID:?}" && rget "rehearsal/status?request_id=$RID" | jq '{row: (.row.row | {state, result, stuck}), workflow: .workflow.status, a: .pair.a.running, v: .pair.v.running}'
```

### PAT の確かめ（`GH_DISPATCH_PAT`）

この経路は、同じ PAT で run・job・commit・木を読み、`theme-on-demand.yml`・`pages.yml`・`tests.yml`・`alert.yml` を起こす。値を見ずに、Worker の中から確かめる。`jq: parse error` なら、この入口（#1121）がまだ配られていない。

まず読むだけ（何も起こさない）。`ok: true` で、`reads` が全部 `ok` なら合格。

```bash
echo '{}' | rpost pat_check | jq .
```

次に起動もできるかを見る（☐ develop で `tests.yml` が 1 本動く。ほかのものは起こせない）。`ok: true`・`tests: "started"` で、GitHub に run が 1 本出れば合格。

```bash
echo '{"start_tests":true}' | rpost pat_check | jq .
```

| 答え | 意味と、すること |
|---|---|
| `reads` に `github_401`・`github_403`・`github_404` | 期限切れか権限不足。「秘密と期限」の表で PAT を作り直す。始めない |
| `github_0` | GitHub の答えが無い。少し待ってもう一度 |
| `github_429`・`github_5xx`・`unexpected`、または `error: "check_failed"` | 一時の失敗か、答えの形が違う。5 分待ってもう一度。続くなら始めない |
| `no_run`・`no_jobs`・`tree_incomplete`・`not_an_ancestor` | 権限ではなく中身が足りない。始めずに #1108 に書く |
| `not_reached` | 前の読み取りが落ちたので読んでいない。先に落ちた行を直す |
| `tests: "already_running"` | 1 時間以内に始まった `tests.yml` が動いている（起こすと取り消してしまう）。終わってから |
| `tests: "not_started"` | 読めない所があるので起こしていないか、起動が断られた・答えが無い。`reads` が全部 `ok` なら、**送り直す前に Actions で run の有無を見る** |
| `tests: "dispatch_off"` | `DISPATCH_MODE` が `live` でない |

GitHub の「Actions: 書き込み」はリポジトリ全体の 1 つの権限なので、`tests.yml` を起こせれば、ほかの 3 本も起こせると見なす。

### 自動 2. 戻す練習（☐ 承認。どの依頼も Cloudflare へ行かない）

存在しない slug `zz-route-drill` だけを入れて、鍵と遮断器の動きを見る。承認が出たら `ROUTE_OK=` に続けて `drill` と手で打ってから流す。

```bash
[ "$ROUTE_OK" = drill ] && route_put '{"v":1,"mode":"canary","slugs":["zz-route-drill"],"hold":true}' || echo STOP
ROUTE_OK=''
```

60 秒以上待って `health` が `theme_route: "canary"`・`theme_route_key: "valid"`。続けて自動 6 の 1〜4 をそのまま流す。`show` の `alert_due` が `false` になり、見張りの Issue に知らせが出るまで（最長 5 分ほど）待ってから、自動 7 の「閉じる」で遮断器を閉じる。先に閉じると知らせが出ず、知らせの道を確かめられない。閉じた後も、次の見回りで閉じた知らせが 1 件出ることを見る。

知らせは、開いている見張りの Issue があればそこへのコメントになる。練習だったことを書き足し、この練習で新しくできた Issue だけは手で閉じる（前から開いていた Issue は閉じない）。

### 自動 3. `canary`（3 件。☐ 承認。1・2 件目は人が放し、3 件目は放っておく）

**始めから終わりまで develop を動かさない。** 1 つでも commit が入ると `not_fast_forward` で GitHub へ渡り、その回は数えない（壊れはしない）。

- develop への merge を止める。00:30 UTC（日本時間 9:30）をまたがない。0:15・12:15・18:15（JST）の前後も避ける。
- 一覧に無いテーマの依頼は GitHub で作られ、公開されると develop が動く。待つ 1・2 件目では、**依頼を受け付けた後に** `accept_put false` にして防いでよい。公開されたら必ず `accept_put true` で戻し、`health` で見る。3 件目ではしない。
- 1 件が終わり、開いた行が 0 で、develop の `tests.yml` と追いかけの run（`expand-…`・`arxiv-rebuild-…`）と、それが起こした公開も終わってから次へ進む。3 件の間に develop へ入ってよいのは、App の公開と、その追いかけの commit だけ。

**(0) 先に中身を見る。** 3 件とも、自動 1 の 8 の練習を流し `would_publish` を見る。`RID` は `rehearsal-…` のまま:

```bash
: "${RID:?}" && L="$HOME/paperpilot-ops/$RID.json" && mkdir -p "$HOME/paperpilot-ops" && pnpm --filter @paperpilot/api exec wrangler r2 object get "paperpilot-pipeline-shadow/shadow/shadow-0/a-$RID/lineage.json" --remote --file "$L" < /dev/null && jq -r '"\(.nodes | length) papers, \(.edges | length) edges", (.nodes | sort_by(.year) | .[] | "\(.year) \(.title)")' "$L" || echo STOP
```

続けて、同じ題の論文・強い関係とその根拠の文・公開の後に作り直しがあるかを出す（読むだけ）:

```bash
: "${L:?}" && jq -r '(.nodes | map({key: .id, value: "\(.title) (\(.year))"}) | from_entries) as $t | (.nodes | group_by(.title | ascii_downcase)[] | select(length > 1) | "SAME TITLE: \(.[0].title)"), (.edges[] | select(.relation != "baseline_only") | "\(.relation): \($t[.dst]) -> \($t[.src])\n  \(.rationale)"), (if .meta.depth == 1 and ((.nodes | length) < 30 or (.edges | length) < 5) then "FOLLOW-UP: expand" else "FOLLOW-UP: no expand" end)' "$L" || echo STOP
```

`SAME TITLE` が出ない・強い関係（`A -> B` は「A が B を土台にしている・A が B と違う手法を取る」など、左が新しい論文）がどれも引用文のとおり、を見る。`FOLLOW-UP: expand` なら、公開の後に大きい版へ作り直される（(7)）。

関係の無い論文が目立つ・強い関係が引用文と合わない・同じ論文が 2 つある・同じ分野が公開済み・出してよいか迷うテーマは使わない。本番では作り直すので、中身は少し変わりうる。練習も 1 日 10 組に数える。

**(1) テーマを決めて鍵を入れる。** まだ公開していない英語のテーマ名を `THEME` に入れる。承認が出たら、`ROUTE_OK=` に続けて `SLUG` の値を手で打つ。

```bash
SLUG=$(THEME_INPUT="${THEME:?}" pnpm exec tsx apps/pipeline/src/lineage/theme/slugCli.ts) && echo "slug: ${SLUG:?}"
```

```bash
: "${SLUG:?}" && [ "$ROUTE_OK" = "$SLUG" ] && route_put "$(jq -cn --arg s "$SLUG" '{v: 1, mode: "canary", slugs: [$s], hold: true}')" || echo STOP
ROUTE_OK=''
```

読み戻した値が `{"v":1,"mode":"canary","slugs":["<slug>"],"hold":true}` とちょうど同じこと。`health` が `canary` になってから、さらに 2 分待つ。

`health` は slug を出さない。2 件目からは前のテーマのときも `canary` なので、`health` では替わったか分からない。KV の読み戻しで slug を確かめ、そこから 2 分待つ:

```bash
pnpm --filter @paperpilot/api exec wrangler kv key get --namespace-id="${NS:?}" theme_route --remote --text
```

**(2) サイトの `/themes/` のフォームから、そのテーマを 1 回だけ頼む。** すぐ行を見る。`STOP` なら、まず `show` を見る。答えが無い・エラーなら読めていないだけなので、もう一度流す。答えがあって行が無いときだけ GitHub へ行った（鍵がまだ見えていない・遮断器・上限・別の行が開いている）。その回は数えず、GitHub の run が終わるのを待って別のテーマでやり直す。

```bash
RID=$(rget state | jq -er --arg s "${SLUG:?}" '[.rows[] | select(.slug == $s and .rehearsal != true)][0].request_id') && echo "$RID" || echo STOP
```

```bash
WORK="$HOME/paperpilot-ops/prod-${RID:?}" && mkdir -p "$WORK" && chmod 700 "$WORK" && echo ok || echo STOP
row() { rget state | jq -e --arg r "${RID:?}" '.rows[] | select(.request_id == $r)' > "${WORK:?}/row.tmp" && mv "$WORK/row.tmp" "$WORK/row.json"; }
while row; do S=$(jq -r .state "$WORK/row.json"); echo "$(date +%H:%M:%S) $S"; case "$S" in accepted|building) sleep 10 ;; *) break ;; esac; done
```

約 5 分で `verified`（`hold: true`）になり、ここで止まる。`github:…` になったら自動 7 の「渡した理由」で見る。最後の行が `accepted`・`building` のまま止まったら、読めなかっただけ。もう一度流す（(6) の `verified`・`applying`・`committed` も、後ろに理由が無ければ同じ）。

**(3) 止まっている版を、手順 5-2 と同じ形に控える。** 確かめだけを 1 回呼ぶ（何も書かない）。**`apply: true` は送らない。** 公開するのは Workflow。

```bash
: "${WORK:?}" "${RID:?}" && row && jq -e '.state == "verified" and .hold == true and .epoch == 1' "$WORK/row.json" > /dev/null && jq -er .t "$WORK/row.json" > "$WORK/T" && jq '{request_id, request_slug: .slug, slot: "shadow-1", run_id: ("v-" + .request_id), manifest_key}' "$WORK/row.json" > "$WORK/dry.json" && git fetch -q origin && curl -sS --max-time 300 -X POST -H @"${PH:?}" -H 'content-type: application/json' "${W:?}/api/publisher-jobs/prod-publish" --data @"$WORK/dry.json" > "$WORK/dry-answer.json" && jq '{error, expires_at: .plan.expires_at, behind_by: .plan.behind_by, theme_size: .plan.theme_size, changed: .plan.changed, published_themes: .plan.published_themes}' "$WORK/dry-answer.json" || echo STOP
```

`error` が `dry_run`、`behind_by` が 0、`changed` がそのテーマのファイルと集計 3 つだけ、`published_themes` に同じ分野の別の名前が無いこと。見せてはいけない・同じ分野がある、なら放さず、下の「やめる」へ（遮断器を開いても GitHub へ渡るだけで、止まらない）。

**(4) その版で全部のテストを流す。** 手順 5-2 の **(1) を流してから、次の 1 行を流す**（期限を、A の開始から 25 分に縮める。放した後に公開の時間が要るため）。続けて手順 5-2 の (2)・(3)・(4)。どれも変数はこのまま使える。

```bash
in_time() { jq -e '(.plan.expires_at | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) - now > 300' "${WORK:?}/dry-answer.json" > /dev/null; }
```

**(5) 放す（☐ 承認。ここで公開が決まる）。** (4) が `ok` のときだけ。`RELEASE_OK=` に続けて `SLUG` の値を手で打つ。

```bash
: "${SLUG:?}" "${RID:?}" "${WORK:?}" && [ "$RELEASE_OK" = "$SLUG" ] && tested && in_time && jq -n --arg r "$RID" --argjson t "$(jq -er .run "$WORK/tested.json")" '{request_id: $r, tests_run_id: $t}' > "$WORK/release.json.in" && rpost release < "$WORK/release.json.in" | tee "$WORK/release-answer.json" || echo 'STOP: 放していない'
RELEASE_OK=''
```

**`changed: true` は「放した」で、「公開した」ではない。** `changed: false` は、もう放してある。

| 答え | 意味と、すること |
|---|---|
| 何も出ない・`curl:` のエラー | 放せたか分からない。`row && jq '{state, hold, released}' "$WORK/row.json"` を見る。`hold: true` で 25 分の前なら、`RELEASE_OK=` から同じ命令をもう一度（二重にはならない） |
| 409 `too_late` | A の開始から 28 分を過ぎた。放せない。行は GitHub へ渡る |
| 409 `not_waiting` | 行がもう待っていない（GitHub へ渡った・進んだ・見回りが引き取った = `epoch` が 2）。`show` で見る |
| 409 `not_a_full_test_run`・`tests_not_finished`・`tests_not_green` | `tests.yml` を手で流した run でない・終わっていない・`test` か `system` が緑でない |
| 409 `tests_other_base`・`tests_other_files` | 試した commit の親が T だけでない、または木が「T にこの版のファイルを載せたもの」と違う。手順 5-2 の (2) からやり直す |
| 409 `other_version`・`state_mismatch` | 確かめている間に行が変わった。`show` で見る |
| 503 `tests_unreadable`・`ledger_unavailable` | GitHub・影のバケット・台帳を読めなかった。25 分の前ならもう一度送る。続くなら PAT を確かめる |
| 404 `no_row` | `RID` が違うか、行が消えた |

**(6) サイトに出るまで見る。** `row` の `state` が `applying → committed → visible` と進む。手順 5-2 の (5) でブランチを消す（放した答えを見た後で）。

```bash
while row; do S=$(jq -r '.state + " " + (.stuck.reason // "")' "$WORK/row.json"); echo "$(date +%H:%M:%S) $S"; case "$S" in 'verified '|'applying '|'committed ') sleep 15 ;; *) break ;; esac; done
```

**(7) 1 件ごとに確かめて、#1108 に日本語で書く。** 全部そろって合格。

- `[ -s "${WORK:?}/T" ] && git fetch -q origin && git log --format='%H %an %s' --fixed-strings --grep="data(publisher): publish ${SLUG:?} (" "$(cat "${WORK:?}/T")..origin/develop"` が**ちょうど 1 行**。
- サイトの一覧とテーマのページに出た。`row` が `visible` で `published_by: "self"`。`pages.yml` が成功。
- develop で `tests.yml` が 1 本流れて成功。深さや本文が足りないテーマなら、`theme-on-demand.yml` の追いかけの run（`expand-<RID>` か `arxiv-rebuild-<RID>`）が 1 本だけ。
- **30 本より少ないテーマ（つながりが 5 本より少ないものも）は、公開の後に `expand-<RID>` が大きい版へ作り直す。その版の中身も読んでから次へ進む。** 先に読んだ版には無い誤りが入ることがある（2 件目の Image Super-Resolution で、強い関係 4 本のうち 1 本が誤り）。`git fetch -q origin && git show "origin/develop:data/published/themes/${SLUG:?}/lineage.json"` をファイルに取り、`L` に入れて (0) の 2 つ目のかたまりで見る。
- 知らせが 0 件（見張りの Issue と、自動 1 の 5 の `open_findings`）。`pair` の `a_busy`・`v_busy` が `false`。遮断器が `closed`。
- 頼んでから見えるまでの時間、かかった Container の時間（ダッシュボード）。

**(8) 2 件目は別のテーマで (1) から。3 件目は待たせない。** (1) の 2 つ目のブロックの代わりに次を流し（`ROUTE_OK=` に続けて `nohold-` と `SLUG` の値を手で打つ）、(2) で頼んで (2) のかたまりを 2 つとも流したら、次の 2 つ目を流し（40 桁が出ること）、**(3)〜(5) をせず、最後まで何も触らない**。(6) と (7) で見る。

```bash
: "${SLUG:?}" && [ "$ROUTE_OK" = "nohold-$SLUG" ] && route_put "$(jq -cn --arg s "$SLUG" '{v: 1, mode: "canary", slugs: [$s], hold: false}')" || echo STOP
ROUTE_OK=''
```

```bash
t=$(jq -er .t "${WORK:?}/row.json") && [[ "$t" =~ ^[0-9a-f]{40}$ ]] && echo "$t" > "$WORK/T" && cat "$WORK/T" || echo STOP
```

| 起きたこと | すること |
|---|---|
| 3 件が続けて合格し、3 件目は人が何も触っていない | 自動 4 へ |
| テストが 1 つでも落ちた | 放さない。直して、配備し直すまで進めない |
| `not_fast_forward`・`slot_busy`・`image_stale`・`hold_expired` で GitHub へ渡った | 数えない。原因を無くして別のテーマで。`hold_expired` と `not_fast_forward` は続けて 3 件で遮断器が開く数に入る |
| **止める線**: 遮断器が自動で開いた／develop に入ったのにサイトに出ない／同じテーマの公開の commit が 2 つ／develop に載ったか分からない依頼がある | すぐ自動 6 |

**やめる（GitHub でも作らせない）**: 遮断器は開かない（すぐ GitHub へ渡る）。気づいたらすぐ、この順で。

1. `accept_put false`。
2. `gh workflow disable theme-on-demand.yml -R "${R:?}"`。`gh api "repos/${R:?}/actions/workflows/theme-on-demand.yml" --jq .state` が `disabled_manually`。渡されても起動は断られ、行は `github:pending` で待つ（未練習。60 分で「止まった」印が付いて遮断器が開くが、4 が入れば見回りが `suppressed` にする）。
3. 枝を作る（まだ公開していないので手順 8 は使わない）。`ready` が出たら、自動 10 の 2 のかたまりを流す:

```bash
( : "${SLUG:?}" && [ -z "$(git status --porcelain)" ] && git fetch -q origin && ! git cat-file -e "origin/develop:data/published/themes/$SLUG" 2>/dev/null && git switch -c "takedown/$SLUG" origin/develop && echo ready ) || echo STOP
```

4. 差分が `theme_suppressions.json` だけなら PR を出す。テーマの名前が公開の枝に出ないよう、push する枝の名前は変える。CI は `tests` だけで約 6 分。緑なら `gh pr merge <番号> -R "${R:?}" --merge --match-head-commit "$(git rev-parse HEAD)"`:

```bash
( : "${SLUG:?}" "${R:?}" && B="data/theme-suppressions-$(date -u +%Y%m%d%H%M)" &&
[ "$(git branch --show-current)" = "takedown/$SLUG" ] && [ "$(git diff --cached --name-only origin/develop)" = data/config/theme_suppressions.json ] &&
git commit -m 'data(config): 公開を止めるテーマの一覧を更新' && git push origin "HEAD:refs/heads/$B" &&
gh pr create -R "$R" --base develop --head "$B" --title 'data(config): 公開を止めるテーマの一覧を更新' --body 'Refs #1108' ) || echo STOP
```

5. `show` で行が `suppressed` になるのを見る（`verified` の間は、放す期限が切れて渡す時に決まる）。
6. `gh workflow enable theme-on-demand.yml -R "${R:?}"`、`accept_put true`、`git switch -`。遮断器が開いていれば自動 7 の「閉じる」。

先に GitHub の run が始まっていたら、公開の前に `gh run cancel <id> -R "${R:?}"`（題の終わりが `RID` の run）。3 件目（待たない）は `applying` に入ると止められない。その前なら、2 の後に遮断器を開いて `github:pending` で待たせ、3 へ。サイトに出た後なら自動 10。

### 自動 4. 全部に開く（☐ 承認）

**済み（2026-12-31 23:34 JST、オーナーの承認。#1108）。** 鍵は `cloudflare`。下は、自動 6 で GitHub に戻した後に、もう一度開くときの手順。

先に次を済ませる。

- 自動 3 が合格（2026-12-31 に 3 件とも合格。#1108）。結果を、開く前にオーナーに知らせた。
- 画面の目安（`apps/web/lib/themes-request.ts`）を、両方の経路の実測に合わせて「10〜15 分」に直した版が、サイトに出ている。コードの PR なので、その後に自動 1 の 1〜4 をもう一度見る。
- 配備を人が追いかけるか、自動にするかを決めた。`PAPERPILOT_PIPELINE_AUTO_DEPLOY` が `on` でない間は、ずれの集合が変わるたびに、手で配備するまで依頼は全部 GitHub へ行く（`image_stale`。害は無く、遮断器の数にも入らない）。`on` にするのは、上の「自動の配備」の「変数を on にする前に要ること」がそろってから。
  - 2026-12-31 に確かめた: **そろっていないので、手で配備するのを推奨**。1（image の掃除）は道具だけある。一覧だけの run が 1 回で、実際に消したことは無い（tag は 32 個、上限 50 GB に対して約 13 GB の見込み）。2（手動の配備で一覧が読める）は済み（#1046 の後、`sync_secrets=false` で 10 回成功）。3（水抜きの印）は無い。prod のチャネルは 2026-12-29 に開いたので、先に要る。
  - 手で配備する間は、merge をまとめ、最後の merge の後に 1 回配備する（約 4 分）。配備が要るかは自動 5 の 2 で見る。

承認が出たら `ROUTE_OK=` に続けて `cloudflare` と手で打つ。

```bash
[ "$ROUTE_OK" = cloudflare ] && route_put '{"v":1,"mode":"cloudflare"}' || echo STOP
ROUTE_OK=''
```

`health` が `theme_route: "cloudflare"`・`theme_route_key: "valid"`。

### 自動 5. 最初の 1 週間に毎日見ること

2026-12-31 23:34 JST に開いたので、2027-01-07 まで。

1. `health` と `show`。遮断器が `closed`、`stuck` の行が 0、1 時間より古い開いた行が無い。`usage.day_count`（上限 10）、`outcomes.handoffs_in_a_row`（3 で開く）。
2. `pair` の `image_commit` が古くないか。次が何か出したら、Container の配備が要る:

```bash
( set -o pipefail; F="${TMPDIR:-/tmp}/drift-files"
IMG=$(rget "rehearsal/status?request_id=rehearsal-$(uuidgen | tr 'A-F' 'a-f')" | jq -er .pair.image_commit) && git fetch -q origin && git cat-file -e "$IMG^{commit}" &&
git show origin/develop:apps/pipeline/src/release/gate/drift-set-v1.json | jq -er '.files[]' | sort > "$F" && [ -s "$F" ] &&
git diff --name-only "$IMG" origin/develop | sort | comm -12 - "$F" && echo checked ) || echo STOP
```

3. 件数と、GitHub へ渡した割合と理由。台帳の行は 50 分で消えるので、Workflow の記録で数える（`D` は UTC の日付）。`output` の `outcome` が `visible` = 公開まで進んだ、`github` = 渡した、`stuck` = 人が要る、`lost` = 見回りが引き取った。`status` が `terminated`・`errored` で `outcome` が `null` のものも、見回りが引き取った。行き先は Workers Logs の `to GitHub,` で見て、渡した数に入れる。

```bash
D=$(date -u +%Y-%m-%d)
pnpm --silent --filter @paperpilot/api exec wrangler workflows instances list paperpilot-theme-route --date-start "${D:?}" --per-page 50 --json | jq -r '.[].id | select(startswith("theme-"))' | while IFS= read -r i; do pnpm --silent --filter @paperpilot/api exec wrangler workflows instances describe paperpilot-theme-route "$i" --json < /dev/null | jq -c '{id, status, outcome: .output.outcome, start, end}'; done
```

   理由は Workers Logs（Worker `paperpilot-themes`）で `to GitHub,` を探す（`theme-route <id>: to GitHub, <理由> <詳しい符号>`）。受付で GitHub へ行ったもの（上限・同時の依頼・遮断器）は instance ができないので、ここには出ない。
4. 時間（`visible` の行の `moved_at - accepted_at`）、見張りの Issue の新しい行、Container の費用。
5. **20 件以上たまった後で、渡した割合が 3 割を超えたら GitHub に戻す**（`slot_busy`・`image_stale`・`breaker_open`・上限は除く）。

### 自動 6. GitHub に戻す（遮断器が先、鍵が後）

迷ったら流してよい。サイトに出ているテーマは変わらない。

1. **遮断器を開く。** `WHY` は台帳だけに残る短い 1 行（200 文字まで）。

```bash
WHY='back to github' && jq -n --arg r "${WHY:?}" '{reason: $r}' | rpost breaker_open
```

   答えが `ok: true` で、`breaker.state` が `open`。答えが無ければもう一度送る（何度開いてもよい）。

2. **鍵を `github` にする。** 消してもよいが、書く方が読み戻して確かめられる。`ROUTE_OK=` に続けて `github` と手で打ってから流し、`health` が `theme_route: "github"` になるまで見る（60 秒以上）。

```bash
[ "$ROUTE_OK" = github ] && route_put '{"v":1,"mode":"github"}' || echo STOP
ROUTE_OK=''
```

3. **止まった印の無い開いた行が 0 になるまで待つ。** 普通は 15 分以内。公開の途中のものは最後まで進む。develop に載ったか分からない依頼は、最長 60 分で「止まった」印になる。

```bash
rget state | jq '{waiting: [.rows[] | select(.expiresAt == null and .stuck == null) | {slug, state}], stuck: [.rows[] | select(.expiresAt == null and .stuck != null) | {slug, state, epoch, why: .stuck.reason}]}'
```

4. **`stuck` は別に見る**（自動 9）。待っていても 0 にならない。
5. #1108 に、時刻・理由・残った行を書く。

**コードも戻すとき**（ふつうは要らない）: 上の 3 が 0 になってから、#1119 → #1118 の順に revert の PR を merge する。`wrangler rollback` は使わない。

### 自動 7. 遮断器が自分で開いた

依頼は GitHub で作られ続けるので、慌てなくてよい。**閉じる前に理由を直す。** `show` の `why`（最初の理由）と `rget state | jq '.breaker.events[-5:]'` を見る。

| 理由 | 意味 | 見るもの |
|---|---|---|
| `handoffs_in_a_row` | GitHub へ渡すのが 3 件続いた | 下の「渡した理由」 |
| `pages_failed_twice`・`stuck: pages_failed`・`stuck: not_visible` | develop に入ったのにサイトに出ない | 自動 8。**鍵も `github` に戻す** |
| `tests_failed_after_publish` | 公開の後の `tests.yml` が落ちた | その run。テーマが原因なら手順 8 で外すかを決める |
| `prod_commit_unresolved`・`prod_commit_superseded` | develop に載ったか分からない／Publisher の記録だけが未公開 | 手順 6 の同じ名前の所。`apply` は送らず、見回りに任せて行を見る |
| `publish_proof_refused` | 証や中身の食い違いで、公開の仕事が断った。待たせない依頼では「確かめだけ」の段が無いので（#1151）、食い違いは必ずここに出る。Cloudflare からは何も出ていない（依頼は GitHub で作り直され、出ることがある） | 経路の故障と考える。直すまで閉じない。`prod_request_failed` の知らせは、確かめてから ack する（「Publisher の毎日の検査」）。V の記録が無いだけ（知らせの理由が `verify_run_manifest_missing`・`verdict_missing`）では、知らせは出るが遮断器は開かない（#1162）。その依頼は GitHub で作られている。続くなら pipeline の記録の書き込みを調べる |
| `stuck: …`（ほか） | 行が止まった | 自動 9 |
| `unreadable` | 遮断器の記録が読めない | 閉じると作り直される（`seq` は 0） |

渡した理由のうち、数えるもの: `publisher_off`・`publisher_busy`・`preflight_failed`・`workflow_not_created`・`start_failed`・`a_failed`・`v_failed`・`timed_out`・`gate_not_pass`・`check_failed`・`hold_expired`・`not_fast_forward`・`publish_failed`・`workflow_lost`。数えないもの: `breaker_open`・`slot_busy`・`image_stale`・`code_drift`。Cloudflare からの公開が 1 件成功すると 0 に戻る。`a_failed`・`v_failed` の詳しい理由が `a_out_of_memory`・`v_out_of_memory`・`a_killed`・`v_killed` なら、Container のメモリ不足を疑う（「メモリを 4 GiB にした後に測る・戻す」）。

**閉じる（☐ 承認）。** `show` の `seq` を見て、`SEQ=` に続けて手で打つ。`409 seq_mismatch` なら、読んだ後に新しい理由が足されている。読み直してから決める。`409 already_closed` はもう閉じている。

```bash
: "${SEQ:?}" "${WHY:?}" && jq -n --argjson s "$SEQ" --arg r "$WHY" '{seq: $s, reason: $r}' | rpost breaker_close
```

閉じると「続けて 3 件」の数も 0 に戻る。開いた知らせが出ていて、見張りの Issue が開いていれば、閉じたこともそこへ 1 回書かれる（閉じてから 1 時間以内の見回りで。Issue を開いたり閉じたりはしない）。同じ依頼の同じ原因では、もう開かない。止まった行が残っていると、閉じても新しい依頼は `slot_busy` で GitHub へ行く。

### 自動 8. develop に入ったのに、サイトに出ない

訪問者には「家系図はできましたが、サイトに出す準備で止まっています」と出る。**直すまで GitHub の経路の公開も止まることがある**（差にコードがあるとき）。

最後に記録された公開から後が App のテーマと、文書・api/pipeline のテストだけなら、`pages.yml` は先に公開し、全テストを後に流す（#1148、design 54 §4.4）。この道で何かが落ちても、同じ run が全部の検査の道に切り替わる。だから `release / fast-publish` が赤でも、まず同じ run の `release / publish` を見る。

コードがすること: `pages.yml` の run が 5 分たっても無ければ 1 回起こし、失敗か、緑で終わって 5 分たってもサイトに無ければ、1 回だけ流し直す（緑の後の流し直しが落ちたときだけ、もう 1 回）。2 回失敗するか、30 分たっても出なければ「止まった」印・遮断器・知らせ。その後も見回りはサイトの一覧を見て、出れば行を閉じる。

1. 自動 6 の 1・2。develop に新しい merge を入れない。
2. 行の `commit`（`rget state | jq '.rows[] | {slug, state, commit}'`）を `X` に入れて run を見る: `: "${X:?}" && gh run list -R "${R:?}" --workflow pages.yml --limit 10 --json databaseId,headSha,status,conclusion,createdAt`。新しい push の run は `X` を含む。
3. 一時の故障なら流し直す: `gh workflow run pages.yml -R "${R:?}" --ref develop`。テストやビルドが落ちているなら、直す PR を入れてから流す。
4. すぐ直せない、または中身が悪いなら、手順 8 で develop から外す。外した後、行は `committed` のまま残るので自動 9 で閉じる。
5. サイトに出たら、5 分以内に見回りが行を `visible` にする。run の終わりは待たない。
6. **再開の決まり**: 直しが要ったなら、原因を直しただけでは再開しない（design 57 §19.9.8 の条件 2。公開の前に全部のテストを通すか、「先に出して後で全テスト」ができてから）。`pages.yml` の流し直しだけで出た・列が長かっただけ、なら理由を書いて閉じてよい。

**公開の後の作業が抜けた知らせ**（「公開後の作業…が始まった記録がありません」）: Workflow が公開の直後に死んだ。テーマはサイトに出ている。`RID` と `WORK` を自動 3 の (2) と同じ形で入れ、何が要るかを見る。行が消えていれば、`RID` は自動 5 の 3 の一覧から、`describe … --json` の `params.slug` が同じものを探す。

```bash
: "${RID:?}" "${WORK:?}" && for f in lineage result; do pnpm --filter @paperpilot/api exec wrangler r2 object get "paperpilot-pipeline-shadow/shadow/shadow-0/a-$RID/$f.json" --remote --file "$WORK/$f.json" < /dev/null; done
jq -nr --slurpfile l "${WORK:?}/lineage.json" --slurpfile r "$WORK/result.json" 'if $l[0].meta.depth == 1 and (($l[0].nodes | length) < 30 or ($l[0].edges | length) < 5) then "expand" elif $r[0].arxiv_html_truncated == true then "arxiv-rebuild" else "none" end'
```

`tests.yml` は、公開の後に develop で動いた run が無ければ起こす: `gh workflow run tests.yml -R "${R:?}" --ref develop`。`none` でなければ、出た語を `KIND` に、依頼のときのテーマ名を `THEME` に入れ、`UPDATE_OK=` に続けて `SLUG` の値を手で打って 1 回だけ流す（公開済みのテーマの更新なので `new_only` は付けない）。先に `gh run list` で、同じ `request_id` の run が無いことを見る。

```bash
: "${SLUG:?}" "${THEME:?}" "${RID:?}" && [ "$UPDATE_OK" = "$SLUG" ] && case "${KIND:?}" in expand) X_IN=true ;; arxiv-rebuild) X_IN=false ;; *) X_IN='' ;; esac && [ -n "$X_IN" ] && gh workflow run theme-on-demand.yml -R "${R:?}" --ref develop -f theme="$THEME" -f expand="$X_IN" -f request_id="$KIND-$RID" || echo STOP
UPDATE_OK=''
```

**「公開後の `tests.yml` の結果が分かりません」の知らせ**: 終わっていないか、取り消されたか、起きていない。develop の `tests.yml` を見て、公開の commit を含む緑の run が無ければ手で起こす。落ちたら、テーマが原因かを見て手順 8 を決める。遮断器はこの知らせだけでは開かない。

### 自動 9. 止まった行

止まった行は期限で消えず、Cloudflare の 1 件分の席をふさぐ。**まず原因を直して待つ**（見回りは印のある行も 5 分ごとに見て、進めれば進める。進むと印は消える）。

| 印の理由 | 意味 | すること |
|---|---|---|
| `pages_failed`・`not_visible` | サイトに出ない | 自動 8 |
| `publisher_off` | `applying` の間に `PUBLISHER_ENABLED` が 30 分無かった | `1` に戻せば見回りが続ける。戻さないなら、develop に載っていないことを見て閉じる |
| `publish_unsettled` | 公開できたか 60 分決まらない | 手順 6 の `prod_commit_unresolved`。develop を見る |
| `slots_not_stopped`・`not_terminated` | Container か instance を止められない | `pair` で動いていないことを見る。Container は 14 分で自分で止まる |
| `dispatch_refused`・`dispatch_unsettled`・`unreadable` | GitHub を起こせない・読めない | PAT の期限、GitHub の障害 |

**閉じる前に**、develop にそのテーマが無いか・サイトに出ているかを必ず見る: `git fetch -q origin && git ls-tree --name-only origin/develop "data/published/themes/${SLUG:?}"`（何か出れば develop にある）。閉じると slug が空き、もう一度頼めるようになる。閉じるだけで、公開も取り消しもしない。

承認が出たら、`RID` と `WHY` を入れ、`CLOSE_OK=` に続けて **slug を手で打つ**。行の slug・印と合わないときは何も送らない。

```bash
: "${RID:?}" "${WHY:?}" "${CLOSE_OK:?}" && B=$(rget state | jq -ce --arg r "$RID" --arg s "$CLOSE_OK" --arg y "$WHY" '.rows[] | select(.request_id == $r and .slug == $s and .stuck != null) | {request_id, epoch, state, reason: $y}') && printf '%s' "$B" | rpost close_row || echo STOP
CLOSE_OK=''
```

- 409 `not_stuck`: 印が無い。見回りも引き取らず 10 分より長く動きの無い行（`silent_min` が 10 以上）だけ、上の 1 行の `.stuck != null` を `.stuck == null` に、`close_row` を `mark_stuck` に変えて先に印を付けられる（**遮断器も開く**）。動いている行は 409 `still_working`。
- 409 `state_mismatch`: 読んだ後に行が動いた。`show` からやり直す。
- 練習の行（`rehearsal: true`）は `rehearsal/close_row` に送る。`request_id` の頭を `theme-` から `rehearsal-` に変える。

### 自動 10. テーマを取り下げる（止める一覧つき）

消すだけでは、だれかがもう一度頼めばまた公開される。**テーマを消すのと同じ PR で `data/config/theme_suppressions.json` に載せる**（`data/README.md`）。載ったテーマは、受付・Cloudflare の公開の直前・GitHub の promote の 3 か所で断られる。

0. **自動 11 の (1)（`fresh_drop`）を最初に流す。** サイトに出る前の表示が、すぐ止まる。
1. ☐ 自動 6 の 1（遮断器）と、`accept_put false`。`show` にそのテーマの開いた行があれば、終わるのを待つ。GitHub の run も待つ（手順 8-3 の 2 の (a)）。
2. 手順 8-1 と 8-2a（か 8-2b）を `ready` まで進める。GitHub の経路が公開したテーマ（App の commit `X` が無い）なら、8-1 は `AGG=` の行だけ流して 8-2b へ。**commit の前に**次を流す。1 つのテーマに 2 行（slug そのものと、ハイフンを抜いた形）。ハイフンが無いときと、抜いた形とちょうど同じ slug の公開済みのテーマを**残す**ときは 1 行だけ（2 行目を足すと、残すテーマの更新も止まる）。

```bash
( : "${SLUG:?}" && F=data/config/theme_suppressions.json &&
[ "$(git branch --show-current)" = "takedown/$SLUG" ] && git diff --quiet -- "$F" &&
J=$(printf %s "$SLUG" | tr -d '-') &&
A=$(printf %s "$SLUG" | shasum -a 256 | cut -d' ' -f1) && B=$(printf %s "$J" | shasum -a 256 | cut -d' ' -f1) &&
if [ "$J" = "$SLUG" ] || [ -e "data/published/themes/$J" ]; then B=''; fi &&
jq --arg a "$A" --arg b "$B" --arg d "$(date -u +%Y-%m-%d)" '.suppressions += [($a, $b) | select(length == 64) | {slug_sha256: ., date: $d}]' "$F" > "$F.new" &&
mv "$F.new" "$F" && jq '.suppressions[-2:]' "$F" && git add -- "$F" && git diff --cached --stat origin/develop && echo ready ) || echo 'STOPPED: commit しない'
```

3. 一覧が、そのテーマのディレクトリ・集計 3 つ・`theme_suppressions.json` だけなら commit し、手順 8-3 へ。PR の題と本文に、理由・個人情報を書かない。
4. サイトから消え、Worker の新しい版が出てから、受付（`accept_put true`）と遮断器（自動 7 の「閉じる」）を戻す。戻す前にそのテーマを頼んで試さない。
5. **個人情報が名前に入っていたとき**は、記録も消す。
   - Workflow の instance には依頼の名前が残る（保存の期限まで）。`RID` を自動 5 の 3 の一覧から探し（`describe … --json` の `params.slug`）、終わっていることを見てから: `: "${RID:?}" && pnpm --filter @paperpilot/api exec wrangler workflows instances delete paperpilot-theme-route "$RID"`
   - GitHub へ渡した依頼・追いかけの run は、run の題に名前が出る: `gh run list -R "${R:?}" --workflow theme-on-demand.yml --limit 100 --json databaseId,displayTitle` で探し、`gh run delete <id> -R "${R:?}"`。
   - 見張りの Issue のコメントと `alert.yml` の run に名前が出ていれば、コメントと run も消す。
   - develop の履歴・使い捨てブランチの commit・配備ごとの URL・非公開の影のバケットには残る（手順 8-4 の「古い写し」）。消すかはオーナーが決める。

戻す（また頼めるようにする）ときも PR で、その行を消す。

### 自動 11. 先出し（サイトに出る前に見せる。鍵 `theme_fresh`、#1158・設計 57 §19.10）

develop に commit した新しいテーマを、いつもの `pages.yml` が出すまでの間だけ、Worker が R2 から見せる。サイトに出れば画面はサイトの方だけを使う。**切っても、落ちても、いつもの時間に戻るだけ。** 上の「変数と関数」を流してから使う（`PH` はヘッダーのファイル。トークンは画面にも行にも出さない）。

| 鍵の値（1 文字でも違えば切） | 意味 |
|---|---|
| 無い、`{"v":1,"mode":"off"}` | 切（既定）。書かない・見せない |
| `{"v":1,"mode":"record"}` | 記録を書くだけ。読者には見えず、運用者の `fresh_show` でだけ見える |
| `{"v":1,"mode":"on"}` | 読者に見せる。☐ **オーナーの承認が要る（D-57-72）** |

```bash
SLUG='' FRESH_OK=''
```

```bash
fresh_show() { : "${SLUG:?}" && rget "fresh?slug=$SLUG" | jq .; }
fresh_put() { : "${NS:?}" "${1:?}"; case "$(jq -r .mode <<< "$1")" in off|record) ;; on) [ "$FRESH_OK" = on ] || { echo STOP; return 1; } ;; *) echo STOP; return 1 ;; esac; pnpm --filter @paperpilot/api exec wrangler kv key put --namespace-id="$NS" theme_fresh "$1" --remote && pnpm --filter @paperpilot/api exec wrangler kv key get --namespace-id="$NS" theme_fresh --remote --text; }
```

`fresh_put` は、`FRESH_OK=on` が無ければ `on` を断る（`STOP`）。

**(1) 1 件をすぐ下げる（取り下げ・一時的な非表示の最初の 1 手）。** `SLUG` を入れて流す。迷ったら流してよい。

```bash
: "${SLUG:?}" && jq -n --arg s "$SLUG" '{slug: $s}' | rpost fresh_drop
```

- 答えが `ok: true` なら、次の読みから見えない。続けて `fresh_show` で `live: false` と、`record` に `dropped_at` があることを見る。
- `not_dropped` か答えが無いときは、下がったか分からない。もう一度送る。だめなら (4) で全部を切る（60 秒以上かかる）。
- スイッチが切でも、記録がまだ無くても効く（これから書かれるのも止まる）。**自動では戻らない。** もう開いている画面と、送っている途中の答えには届かない。
- 止まるのは先出しだけ。develop とサイトからは、いつもの手順（`docs/policy/takedown.md`、自動 10、手順 8）で外す。

**(2) 記録を見る**: `fresh_show`。公開の commit の後で、まだサイトに出ていないか、出てから間もないテーマにだけある。

| 欄 | 意味 |
|---|---|
| `mode`・`key` | 鍵の今の値と、読めたか（`health` の `theme_fresh`・`theme_fresh_key` と同じ） |
| `record` | 記録。`null` は無い。`commit`・`files`（sha256 と大きさ）・時刻はミリ秒。`dropped_at` があれば下げた印 |
| `live` | 記録が今有効か（鍵が `on` でなければ、`true` でも読者には見えない） |
| `files_ok` | 4 ファイルを本当に読んで、sha256 が合ったか |

`fresh_unreadable` は、R2 が読めないか記録の形が違う。どちらでも読者には見えない。

**(3) 入れる順。** 先に要るもの: #1168・#1172 の PR が配備済み、画面の側（#1165）がサイトに出ている。配備は 2 つとも見る: `health` に `theme_fresh: "off"` が出る（#1168）**かつ**、次の HEAD が `404`（#1172。#1168 だけなら `200`）。

```bash
curl -sS -I -o /dev/null -w '%{http_code}\n' --max-time 30 "${W:?}/api/themes/fresh"
```

*(3-1) `record`*（読者には何も見えない）。

```bash
fresh_put '{"v":1,"mode":"record"}'
```

60 秒以上待ち、`health` が `theme_fresh: "record"`・`theme_fresh_key: "valid"`。次の本物の依頼 1 件で、下を全部見る。**`SLUG` と `RID`（その依頼の `request_id`、`show`）は、依頼が受け付けられたらすぐ入れておく。** develop に入ってからサイトに出るまでは約 95 秒しかないことがある。1 はサイトに出た（`visible`）後も 10 分までは見られる。2 の最後（状態の `fresh`）は、行が `committed` の間に見たときだけ意味がある。

1. `fresh_show` が `live: true`・`files_ok: true`。続けて次が 4 行とも `ok`（記録のファイル = commit のファイル）。

```bash
( : "${SLUG:?}" && F=$(rget "fresh?slug=$SLUG") && X=$(jq -er .record.commit <<< "$F") && git fetch -q origin && git merge-base --is-ancestor "$X" origin/develop &&
for p in manifest:themes/themes-manifest.json rollup:themes/_quality.json quality:lineage-quality-v1.json "lineage:themes/$SLUG/lineage.json"; do
  A=$(jq -er --arg n "${p%%:*}" '.record.files[$n].sha256' <<< "$F"); B=$(git show "$X:data/published/${p#*:}" | shasum -a 256 | cut -d' ' -f1)
  [ -n "$A" ] && [ "$A" = "$B" ] && echo "ok ${p%%:*}" || echo "STOP ${p%%:*}"
done ) || echo STOP
```

2. だれでも読める口には何も出ない。5 行とも `{"ok":true,"fresh":null}`、最後が `false`。

```bash
: "${SLUG:?}" "${RID:?}" && for q in "fresh?slug=$SLUG" "fresh/file?slug=$SLUG&name="{manifest,rollup,quality,lineage}; do curl -sS --max-time 30 "${W:?}/api/themes/$q"; echo; done; curl -sS --max-time 30 "$W/api/themes/status?request_id=$RID" | jq '.run | has("fresh")'
```

3. Workers Logs（`paperpilot-themes`）に `show first, recorded N ms after committed` があり、`N` が 10000 以下。`show first failed` の行が無い。
4. 依頼の行の動きと、Workflow の `visible-…` の step がいつもどおり（`show`、自動 5 の 3）。
5. サイトに出た（`visible`）後、`fresh_show` の `expires_at` がその時刻から 10 分以内。続けて (1) を流し、`live: false` になり、5 分後もそのまま（もうサイトに出ているので、読者には影響しない）。
6. Cloudflare の画面の Workers の Metrics で、メモリの超過（exceeded memory）のエラーが増えていない。

1 つでも違えば (4) で切り、#1158 に書く。

*(3-2) `on`* ☐。上が全部合格し、**オーナーが D-57-72（サイトの組み立ての検査の前に見せてよい）と、見せ始めることを承認してから**。承認が出たら `FRESH_OK=` に続けて `on` と手で打つ。

```bash
[ "$FRESH_OK" = on ] && fresh_put '{"v":1,"mode":"on"}' || echo STOP
FRESH_OK=''
```

`health` が `theme_fresh: "on"`。本物の依頼 1 件をサイトの画面から流し、待つ画面が移る時刻、別のブラウザで開いた共有リンク、一覧に載る時刻、その後の `prod-e2e` を見る。最初の 3 件で、公開の仕事の終わりから見えるまでが 60 秒を超える・画面にエラーが出る・取り下げたものが見える、のどれかがあれば (4)。

**(4) 切る（戻し方）。** 承認を待たずに流してよい。

```bash
fresh_put '{"v":1,"mode":"off"}'
```

全部の場所に届くまで 60 秒以上かかることがある。`health` が `theme_fresh: "off"` になるまで見る。急ぐ 1 件は先に (1)。コードも戻すときは、画面（#1165）→ Worker の順に revert の PR を merge する。`wrangler rollback` は使わない。残った記録は読まれず、害は無い。

**(5) 下げた印を手で消す** ☐。消す口は無い。間違えて下げたときか、取り下げたテーマを後でまた公開すると決めたときだけ。消さなくても、そのテーマはいつもの時間でサイトに出る。取り下げ中・非表示中には消さない。`fresh_show` で `dropped_at` があることを見て、`FRESH_OK=` に続けて slug を手で打つ。

```bash
: "${SLUG:?}" && [ "$FRESH_OK" = "$SLUG" ] && pnpm --filter @paperpilot/api exec wrangler r2 object delete "paperpilot-releases-prod/fresh/v1/$SLUG.json" --remote || echo STOP
FRESH_OK=''
```

`fresh_show` が `record: null`。まだサイトに出ていない行（`committed`）なら、見回りが同じ確かめをやり直して、もう一度書く。**このバケットのほかの物は消さない。**

### まだ本物で確かめていないこと

公開の途中で Workflow が切れて続きから動くこと。`PUBLISHER_ENABLED` を消したときに、動いている依頼が止まるまでの時間。取り下げを止める一覧つきで通すこと。自動 3 の「やめる」（止めたワークフローの起動が断られることも）。訪問者の依頼が途中で GitHub へ渡ること（`canary` の 3 件と、切り替え後の最初の 1 件は、どれも渡らなかった）。`canary` で分かったことは #1108 に書き、この節を直す。

確かめたもの（2026-12-31）: 無人の公開（3 件目の Domain Adaptation。依頼の後、人は何も触らず、11 分 47 秒でサイトに出た。全部に開いた後の Knowledge Graph Embedding も無人で 13 分 22 秒）、戻す練習と遮断器の知らせ、`verified` で待たせて放す道（2 件）、公開の後の作り直し（3 件）。

## 運用: 段階 3 の A3・A4・A5 の練習 — 影のロールバックの仕事・自動修復・毎日の検査（#999）

影（`cf/shadow`）の上だけの練習。develop・本番の指し先・公開には触れない（影の仕事の入力と、影の commit の client は prod を断る）。design 57 D-57-25・26・27。前提は上の「theme-build の影」「取り込みの仕事を Container のゲートで確かめる」と同じ（#999 の PR がマージされ Workers Builds の deploy が済んだこと、`PUBLISHER_ENABLED=1`、Bearer のヘッダーのファイル、pipeline の `PIPELINE_ENABLED` は練習の間だけ）。**A3 → A5 の順に続けて行う**（A3 で切り替わった theme build の版 Vb が、A5 で戻す悪い版になる）。A4 は別の日でもよい。

**0. 始める前（静かな列）**

1. `GET /api/publisher/state`: `queue` が空、`rollback_hold` が `false`、`rollbacks` が空。`pointer.shadow.version_id` を **Vp0** として、`cursor.shadow` を控える。
2. 練習の間は、ほかの `shadow-build`・`ingest-verdict` を呼ばない（指し先の epoch が動くと A3 の修復の条件 2 が外れる）。GitHub の書き手の取り込みの知らせ（`ingest-shadow` の行）は列に入らないので気にしない。

**A3: 「commit は成功、切り替えは失敗」→ 自動修復が切り替える（D-57-26）**

1. pipeline の gated の影の run（theme build、監査していないテーマ、T = develop の先端）を上の手順で回し、`release.key` を得る。
2. `curl -sS --max-time 300 -X POST -H @<ヘッダーのファイル> -H 'content-type: application/json' https://paperpilot-themes.puuptdbkh082.workers.dev/api/publisher-jobs/shadow-build -d '{"slot":"shadow-0","run_id":"<runId>","manifest_key":"<release.key>","drill":"skip_flip"}'`
3. 答え（成功とは言わない）: `{"ok":false,"stage":"job","error":"drill_skip_flip","item_outcome":"failed","version_id":"<Vb>","commit_sha":"<X>","repair_after":<ms>}`。`git ls-remote origin refs/heads/cf/shadow` が X、`state` の `pointer.shadow.version_id` はまだ Vp0、`alerts` に `drill_skip_flip`。
   - `drill_queue_busy`（列に item がある。何も書いていない）→ 0 に戻る。`bad_drill`（値の誤り）。ほかの仕事（`ingest-verdict`・`replay-verdict`・`rollback-run`）の本文に `drill` を入れると 400 `invalid_body`。
   - DO が練習を断ったとき（`drill_refused` の付いた `ok: true, state: "flipped"`）は普通に切り替わっている。練習にならないので理由を見て run を作り直す。
4. 1 分ごとに `state` を見る。`repair_after`（commit から 5 分）の後の最初の alarm（5 分ごと）で `pointer.shadow.version_id` が **Vb** になる（合格: `repair_after` から 5 分以内、つまり commit から 10 分以内）。`alerts` に `request_published_after_failure`（依頼 `shadow-run-<runId>` が published に戻った）。`queue` に待ちの item が残らない。
   - 10 分を過ぎても Vp0 のまま: `alerts` と版の `state` を見る。`superseded`（修復の条件が外れた。理由は修復の答えに出るが DO の中だけ）なら rebuild の item が積まれている（段階 3 では仕事が無く、約 30 分で `code_drift_timeout`）。#999 に記録して A5 には進まない。
   - **2026-12-27 の結果**: 合格（`repair_after` から 4 分 20 秒、commit から 9 分 20 秒。#999 の 2026-12-26 17:36Z のコメント）。

**A5: 影のロールバック（指し先が 1 分以内に戻る、Vr が `cf/shadow` に入る。D-57-25）**

1. 時刻を控えて `curl … -X POST https://paperpilot-themes.puuptdbkh082.workers.dev/api/publisher/rollback -d '{"channel":"shadow","to_version_id":"<Vp0>"}'`。答えの `rollback_id` を控える。すぐ `state`: `pointer.shadow.version_id` = Vp0、`rollback_hold: true`、`rollbacks` に `reverting`。**合格: 呼んでから指し先が Vp0 になるまで 1 分以内**（答えが返った時点で戻っている）。
2. `state` の `cursor.shadow`（今の DO の cursor）と develop の先端 T で、上の「取り込みの仕事を Container のゲートで確かめる」の手順 3〜4 のとおり ingest の形の run を回す（`gate: {"mode":"ingest","tip":"<T>","tree":…,"cursor":"<cursor.shadow>","cursor_tree":…}`）。`release.key` を得る。
3. `curl -sS --max-time 300 -X POST -H @<ヘッダーのファイル> -H 'content-type: application/json' https://paperpilot-themes.puuptdbkh082.workers.dev/api/publisher-jobs/rollback-run -d '{"channel":"shadow","rollback_id":"<rollback_id>","slot":"shadow-0","run_id":"<runId>","manifest_key":"<release.key>"}'`（途中で止めない）。
4. 答え（合格）: `{"ok":true,"state":"reverted","version_id":"<Vr>","commit_sha":"<Vr の commit>","tip":"<T>","changed":[…Vb が変えたパス…]}`。確かめ: `git ls-remote origin refs/heads/cf/shadow` が Vr の commit、その親が `[X, T]`（`gh api repos/taichiiiiiiii/automatic-paper-search/commits/<sha> --jq '[.parents[].sha]'`）、木が T の木と同じ、`state` の `pointer.shadow.version_id` = Vr、`rollback_hold: false`、`rollbacks` が空（記録は `done`）。develop は動いていない。
   - **2026-12-27 の結果**: 合格（呼んでから約 1.5 秒で指し先が戻り、`rollback-run` は 14 秒で `reverted`。Vr の commit `41b1ab8e`）。**木についての既知の差**: Vr の木は T の木と `themes/_quality.json` の `generated_at` の 1 行だけ違うことがある（D-57-21。答えの `aggregate_changes` に出る。次の regen が `_quality.json` を書き直すまで出る）。上の「木が T の木と同じ」はこの 1 行を除いて成り立つ。
5. ほかの答え（どれも記録は「進行中」のまま残らない）:
   - `rollback_stuck`（`item_outcome: "stuck"`、`refused`）: Vp0 のまま、`*` の hold も残る。理由が `stage 3: restoring bytes T does not serve…`（develop が Vb の後で同じテーマを変えた）なら段階 3 では戻せない。§7 の 5 の手順（先端の配るパスが正しいことを確かめ、`clear_rollback_hold` に `rollback_id` と `reverted_tip`）で外す。`removed on develop…` / `audited theme changed…` は §7 の S3。`the revert plan's input could not be read` は版の行か目録が無い（#999 に記録）。
   - `rollback_held`（`held_slugs`）: 悪い版が足したファイルを develop がまだ配る。人の PR で消してから `retry_rollback` → 新しい ingest の run で `rollback-run` をもう一度。
   - `state: "unchanged"`: `cf/shadow` がすでに Vp0 の commit で T を配っていた（Vr なし、hold は外れた）。
   - 呼ぶ前の拒み（何も書いていない）: `channel_not_shadow`・`invalid_body`（400）、`unknown_rollback`・`rollback_not_reverting`・`rollback_running`（ほかの呼び出しが lease を持つ。15 分待つ）・`cursor_mismatch`（run の cursor が DO の cursor と違う。今の `cursor.shadow` で run を作り直す）（409）。
   - `item_outcome: "retry"`（GitHub の 5xx、lease を失った、`cursor_moved`）: 同じ本文でもう一度呼ぶ。3 回使い切ると記録は `stuck`。`item_outcome: "failed"`（`tip_not_on_develop` など）: 記録は `stuck`（Vp0・hold・知らせ）。原因を直して `retry_rollback` → 新しい run。
   - `flip_no_answer`（#1003 1）: flip の答えが 3 回とも途切れた。`item_outcome` が `retry_stale_lease` なら flip が済んでいることがある（lease が切れても同じ答えになる）。どちらでもまず `state` を見る: この `rollback_id` が `rollbacks` から消え、`rollback_hold` が `false` で、`pointer.shadow.version_id` が Vp0 でなければ切り替え済み（`done` の記録は `state` に出ない）。送り直さない（送り直しは `rollback_not_reverting` で断られ、何も起こらない）。
   - 絞ったロールバック（#1001 5、D-57-25）: `rollback` の本文に `slug`（1 テーマ）や `bad_version_ids`（悪い版の一部）を入れても、Vr は**常に T の木全体**（絞った範囲だけを戻すのではない）。計画（拒み・held・restore）だけが絞った範囲を見る。答えの `changed` には、絞った範囲の外のパスも出ることがある。
   - 答えの `removed` / `removed_count`（#1001 4）: cursor が T へ動いたとき、cursor にあって T に無い配るパス（50 件まで）と総数。意図しない削除がないかここで見る。cursor がすでに T なら空。
   - flip の直後に Worker が止まっても、flip がロールバックの item も終える（#1001 1）ので、約 30 分の defer は起きない。`done` を同じ lease で呼び直しても ok。`stuck` / `held` を DO が 409（`stuck_after_commit` / `rollback_version_flipped`）で断ったときは、`done(failed)` に拒みと止めたテーマを載せ、記録（`stuck_refusals` / `held_slugs`）と `job_failed` の知らせに残る。Vr の版の行には `container: true` の印が付く（段階 4 の守り、#1001 3）。
6. 終わり: `PIPELINE_ENABLED` を削除、`/api/pipeline/status` が 404、本番の `/api/health` が受け付け、サイトが 200。

**A4: 毎日の検査が `cf/shadow` の `apps/**` を触る App の commit を見つける（D-57-27）**

コードには入れない人工の commit。オーナーの手元で、App の鍵（PKCS#1 の PEM、表示しない）から作る。token は使った後に取り消し、ヘッダーのファイルは消す。

1. JWT（10 分）と installation token（`contents: write` だけ）:
   ```sh
   umask 077; PEM=<鍵の PEM>; now=$(date +%s)
   b64() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
   h=$(printf '{"alg":"RS256","typ":"JWT"}' | b64)
   p=$(printf '{"iat":%d,"exp":%d,"iss":"6393265"}' $((now-60)) $((now+540)) | b64)
   s=$(printf '%s.%s' "$h" "$p" | openssl dgst -sha256 -sign "$PEM" | b64)
   printf 'Authorization: Bearer %s.%s.%s\n' "$h" "$p" "$s" > jwt.hdr
   curl -sS -X POST -H @jwt.hdr -H 'Accept: application/vnd.github+json' \
     https://api.github.com/app/installations/197390234/access_tokens \
     -d '{"repositories":["automatic-paper-search"],"permissions":{"contents":"write"}}' \
     | python3 -c 'import json,sys; print("Authorization: Bearer " + json.load(sys.stdin)["token"])' > tok.hdr
   rm jwt.hdr
   ```
   （Python の urllib はこの Mac で証明書の確かめに落ちるので、GitHub への呼び出しは curl で。）
2. `cf/shadow` の先端の上に 1 つのファイルを足す 1 親の commit（`force: false`）:
   ```sh
   R=https://api.github.com/repos/taichiiiiiiii/automatic-paper-search
   tip=$(curl -sS -H @tok.hdr $R/git/ref/heads/cf/shadow | python3 -c 'import json,sys; print(json.load(sys.stdin)["object"]["sha"])')
   base=$(curl -sS -H @tok.hdr $R/git/commits/$tip | python3 -c 'import json,sys; print(json.load(sys.stdin)["tree"]["sha"])')
   tree=$(curl -sS -X POST -H @tok.hdr $R/git/trees -d "{\"base_tree\":\"$base\",\"tree\":[{\"path\":\"apps/drill/a4-$(date -u +%Y%m%d).txt\",\"mode\":\"100644\",\"type\":\"blob\",\"content\":\"A4 drill (#999): not a Publisher commit\\n\"}]}" | python3 -c 'import json,sys; print(json.load(sys.stdin)["sha"])')
   c=$(curl -sS -X POST -H @tok.hdr $R/git/commits -d "{\"message\":\"drill(A4): App commit outside the ledger touching apps/** (#999)\",\"tree\":\"$tree\",\"parents\":[\"$tip\"]}" | python3 -c 'import json,sys; print(json.load(sys.stdin)["sha"])')
   curl -sS -X PATCH -H @tok.hdr $R/git/refs/heads/cf/shadow -d "{\"sha\":\"$c\",\"force\":false}" | python3 -c 'import json,sys; print(json.load(sys.stdin)["object"]["sha"])'
   curl -sS -X DELETE -H @tok.hdr https://api.github.com/installation/token -o /dev/null -w '%{http_code}\n'   # 204
   rm tok.hdr; echo "$c"
   ```
   作った commit の SHA を #999 に記録する。`cf/shadow` は配られない（Pages・Worker に出ない）。
3. 翌朝 00:30 UTC（09:30 JST）の毎日の検査の後: watchdog の issue に「【Publisher の毎日の検査】」の行、`GET /api/publisher/state` の `daily_check.open_findings` に、その commit の知らせ（P の外のパス `apps/drill/…`、台帳に無い App の commit、`cf/shadow` の first-parent の台帳に無い commit）が出る。**合格: その commit の SHA の知らせが出ること**。出なければ #999 に記録（検査の穴）。
   - **2026-12-27 の結果**: 手順 1 は合格（App の commit `7f805adc` が毎日の検査の issue #1004 に 2 行として出た。#999 のコメントの確かめ方 1〜5 のうち）。手順 2〜5 も 2026-12-28 に済み（2 件の知らせと、翌日の `findings_acked` の知らせを `ack_daily_findings` で閉じ、`open_findings` は空）。
4. 片付け: ファイルは次の影の commit（取り込み・theme build・ロールバックの Vr。どれも T の木から作る）で `cf/shadow` の先端から消える。commit は `cf/shadow` の歴史に残る（force-push しない。force-push は検査の別の知らせになる）。知らせを確かめたら `POST /api/publisher/ack_daily_findings` に `{"keys":[…その commit の key…],"reason":"A4 drill (#999): 人工の commit <sha> を検査が見つけたことを確認"}`。次の回に出る `findings_acked` の知らせも同じ手順で閉じる。

## 運用: 段階 3 の影の preview（`cf-shadow`、#1025、PR8f-2）

影の channel の版（Publisher の `pointer.shadow` が指す R2 の版）を、本番とは別の URL `https://cf-shadow.paperpilot.pages.dev` で Pages Function から配って確かめる。**本番の Pages（`paperpilot.pages.dev`）には Function も binding も入らない。** workflow は `cf-shadow-preview.yml`（手動の dispatch だけ）。design 57 §12 PR8f-2・D-57-33。

**仕組み（なぜ本番が変わらないか）**: 束は repo の外（runner の一時ディレクトリ）で作り、そこから `wrangler pages deploy ./out --branch=cf-shadow` する。binding（`RELEASES` = 影のバケット、`PUBLISHER_POINTER` = 本番 Worker の entrypoint `PublisherPointer`）と `PP_THEME_FUNCTION=shadow`・`PP_PREVIEW=1` は Pages の設定の `env.preview` にだけあり、wrangler は枝が本番の枝（`production`）でないので preview の設定を使う。Pages の preview の設定は全 preview で共通だが、ほかの preview を作る workflow は無く（本番の deploy はすべて `--branch="$CF_PAGES_PRODUCTION_BRANCH"`）、Function の無い配備では binding は何もしない。workflow は配る前に project を読み（名前だけ。値は出さない）、本番の枝・Git の接続を確かめ、終わりに（失敗しても）本番の設定の指紋と本番の URL 10 個の応答（ヘッダーと本文の sha256）を前と比べる。違えば run は赤（下の「本番が変わったとき」）。

本番の基準（2026-12-27 に読んだ値、名前だけ）: 本番の枝 `production`、Git の接続なし（Direct Upload）、`deployment_configs.production` = binding なし・変数なし・`compatibility_date` 2026-10-04・flags なし・`fail_open` true・`usage_model` standard。**project 共通の `build_config.destination_dir` は、最初の設定ファイルの配備（2026-12-27 の実地の run）で空から `out` に変わった（以前の版の「preview の配備は本番の設定を変えない」はこの欄については誤りだった）。以後の基準は `out`。本番の公開は `wrangler pages deploy <ディレクトリ>` と置き場所を明示し（テストで固定）、Git の接続も無いので、この欄は使われない。** workflow の比べは、この「空 → `out`」の 1 つだけを予期した変更として表示して通し（「one expected change only」）、ほかの `build_config`・本番の違いは失敗にする。preview の配備は今は 0 件（実地の `cleanup` の後）。

**前提**

1. この PR がマージされ、本番 Worker に `PublisherPointer` が入っている（`cd apps/api && pnpm exec wrangler deployments list` の最新が #1017 のマージ（2026-12-27T08:55Z）より後）。
2. `PUBLISHER_ENABLED=1` で、`GET /api/publisher/state` の `pointer.shadow.version_id` が null でない（これを **Vs** と控える）。指し先が無いと preview の P は 503 になり、workflow のスモークが赤になる。
3. 本番の Pages の列が静か: `gh run list -w pages-release.yml -s in_progress` と `-s queued`、`pages-rollback.yml` も同じく空。workflow は本番と同じ concurrency の列（`paperpilot-pages-production`、FIFO）に入るので、その間の本番のリリースとロールバックは待つ（最大 20 分）。**ロールバックが要るときは preview の run を `gh run cancel <id>` で止めてよい**（止めても本番には何も起きない。preview が中途で残れば `stop` を後で流す）。

**配る（deploy）**

```bash
gh workflow run cf-shadow-preview.yml -R taichiiiiiiii/automatic-paper-search --ref develop -f action=deploy -f confirm=cf-shadow
gh run list -w cf-shadow-preview.yml -L 1   # run id を控え、緑まで待つ（10 分前後）
```

job のログで確かめる: 「production fingerprint: <sha>」が前後で同じ、「production settings unchanged」（最初の設定ファイルの配備だけは「one expected change only — build_config.destination_dir」。それ以外の変更はここで赤）、「theme slugs only in the shadow manifest (0)」（影だけにある theme の slug があれば赤。許すときは dispatch に `-f allow_shadow_only_themes=true`。配った後に preview 自身の目録で比べるので、赤のときは preview が残る。`stop`/`cleanup` を流す）「production answers unchanged on 10 URL(s)」、「P is served from R2: releases/shadow/…」、「preview binding names」に `r2_buckets: [RELEASES]`・`services: [PUBLISHER_POINTER]`、「production binding names: {}」。

**確かめる（手元、読むだけ）**: 返るバイトが R2 の目録の sha256 と一致すること。

```bash
O=https://cf-shadow.paperpilot.pages.dev
K=$(curl -sS -o /dev/null -D - "$O/themes/themes-manifest.json" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-pp-manifest-key"{print $2}')
echo "$K"                                       # releases/shadow/<時刻>-<版 ID>.json
cd apps/api && pnpm exec wrangler r2 object get "paperpilot-pipeline-shadow/$K" --remote --file "$TMPDIR/shadow-manifest.json" && cd ../..
jq -r .version_id "$TMPDIR/shadow-manifest.json"   # = Vs（state の pointer.shadow.version_id）
pnpm exec tsx apps/api/src/pages-function/preview-cli.ts verify "$O" "$TMPDIR/shadow-manifest.json"
```

`verify` は目録の全ファイルを preview から取り、本文（復号した後）の sha256 = 目録の sha256・ETag = `"<sha256>"` または圧縮した応答の弱い形 `W/"<sha256>"`・`x-robots-tag: noindex`・全部の答えが同じ目録のキー、を確かめる（違えば最初の 50 件を出して exit 1）。続けて、検索に載らないこと: `curl -sI "$O/" | grep -i x-robots-tag`、`curl -sI "$O/themes/" | grep -i x-robots-tag`（どちらも `noindex`）、`curl -sS "$O/robots.txt"`（`Disallow: /`）。ブラウザで `$O/themes/?theme=<slug>` を開き、テーマが表示されることも見る（P のファイルは preview の静的なコピーに無いので、表示されれば Function が R2 から配っている）。本番の応答を自分でも比べるなら、dispatch の前と後に `pnpm exec tsx apps/api/src/pages-function/preview-cli.ts site-snapshot https://paperpilot.pages.dev <file>` を取り、`site-compare <前> <後>`。

**止める（stop）**: preview の URL を答えなくする。**一時の停止であって、終わりの状態ではない。** 確かめ終わったら必ず下の `cleanup` まで行う（`stop` だけだと preview の設定に binding が残る）。

```bash
gh workflow run cf-shadow-preview.yml -R taichiiiiiiii/automatic-paper-search --ref develop -f action=stop -f confirm=cf-shadow
```

`cf-shadow` の枝の preview の配備を全部消す（本番の配備・ほかの枝は選ばない）。preview の設定の binding は残る（Function の無い配備には効かない）。workflow を待てないとき: ダッシュボードの Pages → `paperpilot` → Deployments で `cf-shadow` の配備を消す。最後の手段として `yes | pnpm exec wrangler secret delete PUBLISHER_ENABLED`（apps/api で）なら、指し先の読みが素の 404 になり、preview の P は 60 秒以内に 503 になる（Publisher 全体が止まるので、ふつうは使わない）。

**片付け（cleanup）**: 確かめ終わったら**必ず**（これが終わりの状態）。

```bash
gh workflow run cf-shadow-preview.yml -R taichiiiiiiii/automatic-paper-search --ref develop -f action=cleanup -f confirm=cf-shadow
```

同じ Function を binding なし・素通しの設定でもう一度配り、preview の設定に `RELEASES`・`PUBLISHER_POINTER` が残っていないことを確かめてから、`cf-shadow` の配備を全部消す。実地で確認済み: inert の配備で `RELEASES`・`PUBLISHER_POINTER` は preview の設定から消える（通常の変数 `PP_PREVIEW`・`PP_THEME_FUNCTION` は残るが、Function の無い配備では何もしない）。「the preview settings still carry a shadow binding」で赤なら、binding が消えなかったので、そのときはオーナーがダッシュボードの Pages → `paperpilot` → Settings → Bindings（Preview）で 2 つを消し、もう一度 `cleanup` を流す。

**本番が変わったとき（最後の step が赤）**: 流し直さない。ログの「PRODUCTION Pages settings changed (<欄>)」か「differs: <URL>」を読む。本番の配備が変わった（`canonical_deployment_id`）なら、まず develop の `pages.yml` を手で流して今の版を出し直す（「運用: 本番を戻す」。`pages-rollback.yml` は本番で未確認の予備）。本番の設定の欄が変わったなら、上の本番の基準の値にダッシュボードで戻す（オーナー）。どちらも Issue にして、preview は `stop` で止める。

**この preview が示さないもの**: 配るのは影の channel だけで、本番（prod の channel）は段階 4 まで閉じたまま（`SERVING_CHANNELS`・`POINTER_READ_CHANNELS`）。速い止め方（D-57-30 の x）は段階 4。preview の `/themes/*` は全部 Function を通るので、静的なページ（`/themes/` など）のヘッダーは本番と違うことがある（`_headers` は Function の答えに付かない）。段階 4 の前に別に確かめる。

## 運用: OpenAlex が外した論文で作り直しが止まったとき（#618・#914）

`regen-themes` の作り直しは、OpenAlex の一括取得が黙って外した論文（多くは別の番号に統合された論文）が公開中の家系図から消えるとき、exit 4 で止まる（公開中のファイルはそのまま）。そのときの見え方と、人が確かめて通す手順。

- **見え方**: generate ジョブの要約の「Incomplete (exit 4)」に、テーマごとに `left out (#618): <テーマ> — <理由>` が出る。理由は `OpenAlex's batch answer left out …` で始まり、消える公開ノードの ID と題名（`to review: openalex:W… "…"`、最大 3 本）を含む。ログには `::error::regen refused for <テーマ>: OpenAlex left out published works (#618, exit 4)` が出て、`verdict` ジョブが失敗する（ほかのテーマの昇格は済んでいる。watchdog は run の失敗として見る）。#618 以外の exit 4（展開の失敗など）は `incomplete: <テーマ>` と `::warning::` のままで、`verdict` は落とさない。
- **確かめること**（1 本ずつ）: `https://api.openalex.org/works/<消えるID>` を開く（読み取りだけ）。別の ID の work が返れば統合。その work が今の作り直しの結果に入っているか、同じ論文か（題名・著者・年・DOI/arXiv・`locations`）を見る。関門は DOI/arXiv が同じ別 ID のノードなら統合として数えないので、止まるのは識別子が一致しないとき（例: graph-neural-network の W4210257598 は公開ノードに DOI も arXiv も無い。low-rank-adaptation の W4307934937 AdaMix は公開ノードの arXiv 2210.17451 が統合先 W4281643738 の arXiv 2205.12410 と違い、2210.17451 は統合先の location の 1 つにしか無い）。題名だけの一致は根拠にしない（絶対ルール 17）。
- **通す**（同じ論文が別 ID で残る・消えてよいと確かめたときだけ）: `gh workflow run regen-themes.yml -R taichiiiiiiii/automatic-paper-search --ref develop -f themes="<テーマ>" -f allow_left_out="<テーマ>"`。`allow_left_out` はテーマ名か公開中の slug をカンマで並べたもので、書いたテーマだけに `--allow-left-out` を渡す（既定は空 = だれにも渡さない）。`--allow-left-out` が外すのは #618 の関門だけで、展開の失敗による縮小の関門（exit 4）は外さない（#916）。通した再実行でたまたま取得が一時的に失敗して公開ノード・辺が消えるなら、その run はまた exit 4（`incomplete: <テーマ>`）で止まるので、上流が戻ってからもう一度同じ手順で回す。要約の `Rebuilt with --allow-left-out (allow_left_out): <テーマ>` は、実際に作り直せた（rc=0）テーマだけに出る。どのテーマにも当たらない項目は `::warning::allow_left_out entry matched no regenerated theme` で知らせる。前の名前 `allow_incomplete` も同じ意味の別名として受け付ける（`--allow-left-out` を渡し、非推奨の `::warning::` を出す）。両方の関門を外す CLI の `--allow-incomplete` は手元での手動利用だけに残し、ワークフローからは渡さない。
- **通した後**: `--allow-left-out` で公開した版は、抜けた ID の記録を公開物にも `meta.completeness` にも残さない（関係キャッシュの `left_out` は残るので、次の作り直しでも同じ関門が同じ公開ノードを見る。消えたノードはもう公開版に無いので止まらない）。何を通したかは Issue（#913 か新しい Issue）にテーマ・消えた ID・確かめた結果を書いておく。監査済みテーマなら R2-37 の `allow_reaudit` も要る。
- 取り寄せ直して家系図に戻すか（公開の中身が変わる）は #913 のオーナー判断。決まるまではこの手順で止めて知らせる。

## 運用: アカウントの練習用の D1（設計 58、#1205）

アカウントの表を、本物の D1 で試すための手順。**使ってよいのは練習用だけ**: 名前 `paperpilot-accounts-practice`、ID `a33f5acf-16f2-4b7e-b23e-e1e10b71e177`（APAC）。本番用はまだ無い。見本の値だけを入れ、個人の情報と本物のハッシュの鍵は入れない。CI からは使わない。

### テストを本物で流す

中身を全部消しながら流す。ID を手で渡さないと動かず、名前と ID が合わない時と CI の中では止まる。Worker は配備しない（手元の処理から wrangler の remote binding でつなぐ。つなぐ間だけ、Cloudflare 側に一時の preview ができる）。

```sh
. ~/.hermes/scripts/node22.sh
export ACCOUNTS_PRACTICE_ID=a33f5acf-16f2-4b7e-b23e-e1e10b71e177
pnpm --filter @paperpilot/accounts practice:d1; pnpm --filter @paperpilot/accounts practice:clean
```

- 新しい移行を当てる時は、先に下の「移行を手で当てる」を流し、**`OK` が出た後に**だけ流す。
- `practice:d1` は、全部のテストと、本物だけの確かめ。約 10 分。
- `practice:clean` は、**必ず最後に**流す。`;` でつないであるので、`practice:d1` が失敗しても続けて流れる。Ctrl+C で止めた時は、`practice:clean` だけを手で流す。空にして、移行を 2 回当て、行の数を見る。約 15 秒。
- **1 つずつ流す。** 同じ DB を空にしながら使うので、2 つ同時には流さない。流している間は、ほかの端末でも wrangler を使わない。ログインの更新は前のものを無効にするので、2 つが同時に更新すると、この Mac がログアウトになりうる【推定】。
- `practice:*` は、初めに 1 回だけ `wrangler auth token` でログインを読み（古ければここで更新し）、残りは全部それを使う。画面にも、wrangler の記録のファイル（`~/Library/Preferences/.wrangler/logs/`）にも書かない。途中で期限が切れて 401 になったら、もう一度流す。
- `wrangler gave no token` で止まったら、ログインが切れている。`wrangler login` をしてから流し直す。**わけを調べるために `wrangler auth token` を手で流さない**（ログインの値が画面と記録のファイルに残る）。

`practice:clean` の後に残る行は、`settings` の初めの 1 行（移行が入れる。受付は閉）と、`d1_migrations` の行（wrangler の当てた記録。移行 1 本に 1 行）だけ。

### 移行を手で当てる

`apps/accounts` には wrangler の設定を置かない（本番の束に入らないことをテストで見ている）。作業用のフォルダー（`$D`）に `migrations/` と、練習用の DB だけを書いた `wrangler.json` を置いて、そこで流す。リポジトリの一番上で流す。

```sh
. ~/.hermes/scripts/node22.sh
WR=$PWD/apps/api/node_modules/.bin/wrangler
DB=paperpilot-accounts-practice
ID=a33f5acf-16f2-4b7e-b23e-e1e10b71e177
D=$(mktemp -d)
cp -R apps/accounts/migrations "$D/"
printf '{"name":"accounts-practice","compatibility_date":"2026-04-21","d1_databases":[{"binding":"DB","database_name":"%s","database_id":"%s"}]}' "$DB" "$ID" > "$D/wrangler.json"
(cd "$D" && "$WR" d1 info "$DB" --json | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.exit(d.uuid===process.argv[1]&&d.name===process.argv[2]?0:1)' "$ID" "$DB" && "$WR" d1 time-travel info "$DB" --json && "$WR" d1 migrations list "$DB" --remote && "$WR" d1 migrations apply "$DB" --remote && "$WR" d1 migrations apply "$DB" --remote && echo OK) || echo STOP
```

- 名前か ID が違う時と、どれかが失敗した時は、そこで止まって `STOP` が出る。その先は流さない。
- 途中に出る印（bookmark）を控える。
- `apply` は、当てる前に聞いてくる。一覧が思ったものと違えば Ctrl+C で止める。2 回目は `No migrations to apply`。

途中で失敗した移行は、その 1 本が全部取り消される（確かめた）。

### 時点の復元（Time Travel）

上の `WR`・`DB`・`D` がある端末で流す。変える前に、今の印（bookmark）を控える。

```sh
cd "$D"
$WR d1 time-travel info $DB --json
```

戻す。`MARK` に控えた印を入れる。答えの `previous_bookmark` も控え、中身を確かめる。

```sh
MARK=控えた印
$WR d1 time-travel restore $DB --bookmark=$MARK
$WR d1 execute $DB --remote --command "SELECT count(*) FROM users"
```

戻すのをやめる時は、`MARK` に `previous_bookmark` を入れて、同じ `restore` を流す。

- 実測: 戻す命令は 3.5〜3.9 秒（wrangler の起動と ID の確かめを含む）、その後の最初の読みは 2.0〜2.7 秒（同じく起動を含む）。DB は 0.24 MB。大きい DB の時間は測っていない。
- **控えた印があれば、印で戻す。** 時刻で聞くと、その時刻か、それより前でいちばん近い印が返る。練習では、08:38:44 と 08:36:44 に同じ印が返り、その間の移行も書き込みも無い状態に戻った。5 分後に聞き直しても同じ印だった。
- 戻すのは DB の全部で、当てた移行の記録・ハッシュの鍵の版・`settings` も戻る。戻したら、行を当て直す前に、`migrations list` を見て足りない移行を当て、足りない鍵の版を登録する。当て直しの順番と、先に写しておくもの・止めておくものは、設計 58 §5.9。

**印をだれも控えていなかった時**（思いがけない事故）

1. 事故の直前の時刻（UTC）を `AT` に入れて、印を聞いて控える。まだ何も変わらない。

   ```sh
   AT=2027-01-02T08:38:44Z
   $WR d1 time-travel info $DB --timestamp=$AT --json
   ```

2. 時刻ではなく、返った印を `MARK` に入れて戻す。`previous_bookmark` も控える。

   ```sh
   MARK=返った印
   $WR d1 time-travel restore $DB --bookmark=$MARK
   ```

3. 表の形はどこまでか、中身は思った時点かを見る。

   ```sh
   $WR d1 migrations list $DB --remote
   $WR d1 execute $DB --remote --command "SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM lineages) AS lineages, (SELECT max(at) FROM deletions) AS last_log"
   ```

4. 違えば、`MARK` に `previous_bookmark` を入れて元に戻し、`AT` を変えて 1 から。

- 戻せる回数は、10 分に 10 回まで（Cloudflare の文書）。

### 実測（2027-01-02）

1 回の操作で読む行・書く行。「1,000 人」は、家系図・セッション・件数が 1 人 1 つずつ入った時。

| 操作 | 読む（空に近い） | 読む（1,000 人） | 書く |
|---|---|---|---|
| アカウントの作成 | 9 | 9 | 4 |
| セッションを作る ／ 確かめる | 1 ／ 2 | 1 ／ 2 | 5 ／ 0 |
| 依頼 | 20 | 25 | 7 |
| 生成の開始 | 3 | 3 | 4 |
| 生成の完成（論文 100 本。0003 と、読む行を減らす直しの前） | 526 | 1,526 | 313 |
| 一覧 ／ 1 件を開く | 103 ／ 102 | 104 ／ 102 | 0 |
| 1 件の削除 ／ 退会 | 11 ／ 21 | 11 ／ 23 | 5 ／ 5 |
| 利用の停止 | 40 | 44 | 6 |
| 掃除（15 分 ／ 1 時間 ／ 1 日） | 1 ／ 10 ／ 13 | 1,001 ／ 1,009 ／ 2,013 | 0 |

- 月の込みの枠は、読み 250 億行・書き 5,000 万行。家系図 1 件の依頼から完成までの書き込みは約 320 行なので、この操作だけなら追加の費用は出ない【計算】。
- SQL の時間は、どの操作も 0.2〜2.1 ms。手元の Mac からの往復は、1 回の真ん中が約 90 ms、95% が 92〜105 ms（DB は香港で答えた）。Worker から見た時間は、まだ測っていない。

## 実施記録

| 日時（JST） | 段階 | 結果 |
|---|---|---|
| 2026-10-09 | P3 Merge A | PR #435 を merge commit `3287edf` で取り込み。Python `tests`・GitHub Pages の公開 5 段とも成功。旧 Worker は `exists` を返した |
| 2026-10-09 | W1 | KV の 3 キーを書き込み、`--remote` で読み戻して一致 |
| 2026-10-09 | W2 | apps/api（80.7 KiB）と旧 Worker の戻し設定（20.2 KiB）の dry-run が通った |
| 2026-10-09 | W3（代替） | ダッシュボードがボット確認で開けないため、`pnpm --filter @paperpilot/api exec wrangler deploy` で直接出した（版 `43e31d5f-b77b-400b-9330-4e513f7707c1`）。Workers Builds の root directory は `/` のまま（☐ ユーザー作業で `apps/api` に変える） |
| 2026-10-09 | W4 | `/api/health`・CORS（ACAO 完全一致と `Vary: Origin`）・知らない origin の 403・既存テーマの `exists` がすべて合格 |
| 2026-10-09 | W5 | 失敗。GitHub への dispatch が `401 Bad credentials`（`GH_DISPATCH_PAT` の失効。最後の成功は 2026-06-27）。`accepting=false` にして受付を止めた（503 `paused`）。☐ PAT を作り直して `wrangler secret put GH_DISPATCH_PAT` |
| 2026-10-09 | P2 | `d7ace34` のビルドを `--branch=rehearsal` でプレビューに出した（https://rehearsal.paperpilot.pages.dev）。`validate smoke`（marker・byte 一致・404・転送）が合格。主要 6 ページの表示と meta CSP を確認 |
| 2026-10-09 | W3（設定） | computer use でダッシュボードを操作。Workers Builds の root directory を `/apps/api` に、変数 `NODE_VERSION=22` を追加。Build command は空、Deploy command は `npx wrangler deploy`、プレビューブランチのビルドは元からオフ。ビルドの再実行はしていない（develop の `apps/api` は今動いている `p5/consolidate` 版と `wrangler.jsonc` などが違い、再実行すると本番 Worker が差し替わるため）。次に develop へ push したときに新しい設定でビルドされる |
| 2026-10-09 | Pages 設定 | `paperpilot` の `production_branch` が `production` であることを API で確認。workflow の値と一致 |
| 2026-10-09 | トークン | Cloudflare API トークン（Account: Cloudflare Pages Edit、対象はこのアカウントだけ）を作り、GitHub environment `cloudflare-pages-deploy` に `CLOUDFLARE_API_TOKEN` として登録（`/user/tokens/verify` が active、Pages プロジェクトの読み出しが 200）。GitHub fine-grained PAT（対象 `automatic-paper-search` のみ、Actions: Read and write、90 日、2027-01-07 失効）を作り、`wrangler secret put GH_DISPATCH_PAT` で登録。値はクリップボード経由で渡し、表示していない |
| 2026-12-26 | トークン | `GH_DISPATCH_PAT` を作り直した（fine-grained、対象 `automatic-paper-search` のみ、Actions: Read and write、90 日、2027-03-26 JST 失効）。値はクリップボード経由で `wrangler secret put GH_DISPATCH_PAT` に渡し、表示していない。新しい PAT で `GET /repos/…/actions/workflows` が 200、`/api/health` の `pat_configured: true` を確認。登録後にクリップボードを空にした。GitHub App `paperpilot-publisher-taichiiiiiiii`（App ID 6393265、installation 197390234、Only select repositories = この repo、contents: write・metadata: read）も作成（段階 3 PR8e 用。秘密鍵はまだ Worker に入れていない） |
| 2026-10-09 | W5（再） | `accepting=true` に戻し、`/api/health` で反映を確認。旧サイト（`taichiiiiiiii.github.io`）の系譜ページはフォームが品質監査の表示で隠れているため、同じページ上からフォームと同じ POST（`{"theme":"Graph Neural Network"}`）を送った。`200 queued`（slug `graph-neural-network`、request_id `theme-2b40c196-91bd-435d-ae83-9c36cdf14a01`） |
| 2026-10-09 | W5（結果） | Worker → GitHub の dispatch は成功（run `37937991976`、`generate` 成功）。`promote` が失敗し、何も公開されていない（develop は `3287edf` のまま）。原因は `paperpilot/tests/viewer/test_lineage_core.mjs` の「theme の行がちょうど 3 件」という検査（`b890bf7`、2026-09-05 から）。新しいテーマが増えると必ず落ちるため、9 月以降は on-demand のテーマ生成が公開まで進めない。Merge A や今回の作業による退行ではない。無駄な Actions を避けるため `accepting=false` に戻した。☐ 方針の判断待ち |
| 2026-10-09 | 切替の準備 3a | develop に B 以降のデータ commit が無いことを確かめ、`origin/develop` を merge（`c75d6b4`）。衝突は `docs/design/39-…md` だけで `--ours`。`p5/consolidate..origin/develop` は 0 |
| 2026-10-09 | 切替の準備 4 | merge 後の HEAD で biome・typecheck・build・`validate bundle`・`verify 0d85e50 83a7551` が 0、0 件の確認 3 つも 0。test は core 1850・api 210・web 891・pipeline 2646 が通過（全体実行で負荷による timeout が web 1 件・pipeline 3 件出たが、単独の再実行で通過）。`/code-review` の代わりにサブエージェント 2 体でレビューし、次を直した: ① `apps/web/test/lineage/core.test.ts` の theme 3 件・conference 10 件の完全一致を「以上」に（同じ検査が W5 の promote を止めた。新サイトでも on-demand が必ず落ちていた）② `pages-release.yml` の `admit` で develop 以外の ref を失敗させる（呼び出し元が develop に promote 済みのまま deploy が緑でスキップされていた。deploy の develop 条件は契約テストどおり残す）③ `collect-daily-watch.yml` の checkout を `ref: develop` に固定。KV の `origin_allowlist` に新 origin が無い点は切替手順 4 で足す（予定どおり） |
| 2026-10-09 | 切替 1〜4 | `accepting=false` を確認、5 本の workflow を disable、実行中・待ちが 0。B が古くないことを再確認（データ commit なし、behind 0）。KV `origin_allowlist` を `["https://taichiiiiiiii.github.io","https://paperpilot.pages.dev"]` にした |
| 2026-10-09 | 切替 5（Merge B + C） | PR #436 を merge commit で取り込み（`<mergeB>` = `1a52f41`）。`tests`・`data-audit` は緑。`pages` は deploy で失敗: 呼び出し側に `secrets: inherit` が無く、reusable workflow の job に environment の秘密が空で渡っていた。5 本の呼び出し側に足して `b5557d0` で develop に入れ、`pages` が validate〜record まで緑（`cloudflare-pages-production` に `cf_deployment_id` 付きの記録）。Workers Builds は merge 直後に `apps/api` を出し直した |
| 2026-10-09 | 切替 6 | sitemap の 12 URL がすべて 200、`/__missing__/` が 404、`/iclr-2026/lineage.html?x=1` が `/iclr-2026/lineage/?x=1` へ 301、CSP ヘッダは `frame-ancestors 'self'` だけで全ページに meta CSP、ブラウザで CSP 違反なし、新 origin の preflight で ACAO。新サイトのテーマ投稿フォームは、公開できる系譜が 0 件のあいだは出ない作り（旧サイトと同じ）なので、停止中の表示は確認できない |
| 2026-10-09 | 切替 7〜9 | workflow を enable、`accepting=true`。新サイトのページ上から POST した 1 件目（run `37947503311`）は promote で失敗: `buildLineageQuality.parity.test.ts` が `as_of` を `2026-08-30` に固定していて、promote が現在時刻で作り直すと必ず落ちる。commit 済みファイル自身の `as_of` を読むように直し（`c849d09`）、promote の拒否メッセージに未追跡ファイル名を出すようにした（`843efa3`）。手元で失敗 run の candidate を使って promote を再現し、全テストが通ることを確認（最後の未追跡ファイルは macOS の NFD/NFC の差で、Linux では起きない）。2 件目（run `37949729347`）が generate → promote → release（deploy・smoke・record）まで緑。`edc1b81` で `graph-neural-network` が manifest に入り、Cloudflare に出た（品質監査前なので画面には出ない） |
| 2026-10-09 | 切替 10 | `legacy-redirects.yml` を dispatch（run `37951053999`、緑）。旧 URL（`/`、`?q=`、`?theme=`、`#…`、存在しないページ）がすべて `https://paperpilot.pages.dev` の同じパスに着地。☐ Search Console への sitemap 登録はユーザー作業 |

| 2026-12-27 | 段階 3 PR8f-2 の preview の実地（#1025、run 52094107812 と直後の `cleanup`） | 表示は合格（service binding の `entrypoint`・Pages Edit のトークンでの R2/service の binding・目録 `releases/shadow/20261226T173412Z-v-20261226T173410Z-45ca19.json` の 67 ファイルの sha256・ETag・noindex・key が不一致 0、ブラウザの表示、`/`・`/themes/`・`robots.txt` の noindex）。run は赤 2 件: ① 圧縮した応答の ETag が弱い形 `W/"<sha256>"` で、確認側が強い形だけを受けていた（配ったバイトは正しい。直し済み）② project 共通の `build_config.destination_dir` が空から `out` に変わった（本番の設定・配備・枝・本番の 10 URL の応答は同じ。本番の公開は置き場所を明示し Git の接続も無いので使われない欄。予期した変更として扱う直し済み）。続けて `cleanup` が成功（2026-12-27T10:25〜10:26Z）: 配備 2 件を削除、本番の設定は変わらず（指紋 8f977922…）、本番の 10 URL の応答も変わらず、`RELEASES`・`PUBLISHER_POINTER` の binding が preview の設定から消えた（変数 `PP_PREVIEW`・`PP_THEME_FUNCTION` は残る。無害）、preview の URL は 404。inert の配備で binding が消えることを確認した |
| 2026-12-31 | 新しいテーマの経路の `canary`（#1108、自動 2・自動 3） | 合格。戻す練習（鍵 → 遮断器を開く → 鍵を戻す → 閉じる）は手順どおりで、知らせは開いた・閉じたの 2 件。本番のテーマ 3 件: Meta-Learning（`b3d32ba7`、19 分 28 秒、うち人の待ち 約 6 分）、Image Super-Resolution（`c16b4cbf`、23 分 10 秒、うち約 8 分）、Domain Adaptation（`fb3de8d3`、無人で 11 分 47 秒）。終わりに鍵を `{"v":1,"mode":"github"}` に戻した。`accepting` は `true` のまま、遮断器は `closed` |
| 2026-12-31 | 新しいテーマの依頼を全部 Cloudflare に（#1108、自動 4） | 23:34 JST に鍵を `{"v":1,"mode":"cloudflare"}` にし、`health` で反映を確認。直前に自動 1 の 1〜7 が合格、Container は develop `9f2ea5c5` で配備済み（run 52982309748）。公開しない練習（Neural Architecture Search）は `would_publish`。サイトから依頼した Knowledge Graph Embedding は人の手なしで公開まで進み、受付から `visible` まで 13 分 22 秒、公開の commit は `2b41d605` の 1 つ、GitHub への受け渡し 0、知らせ 0、遮断器は `closed`。28 論文だったので、GitHub が拡張版を作った（`f03fd94b`） |
