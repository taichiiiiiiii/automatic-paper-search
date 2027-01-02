# 41. 系譜の公開方針と生成の信頼性

- 決定: 2026-10-10（ユーザーと合意）
- 背景: [40](40-post-cutover-roadmap.md) の R2 で、系譜が 1 件も公開できない原因を調べた結果、作りの問題が 3 つ見つかった
  1. LLM が壊れても誰も気づかない（2026-08 にキー失効・モデル終了。約 2 か月、推測の関係で「成功」していた）
  2. テーマ外の判定が、題名一致などの規則の積み重ねで場当たり的
  3. 「依頼してすぐ生成」と「公開には人手監査が必須」が両立していない（依頼された系譜は永久に公開されない）

## 決定

### D1. 公開方針: 混合

| 区分 | 条件 | 表示 |
|---|---|---|
| 監査済み | 自動検査を通り、かつ人手監査に合格 | 「監査済み」の印。通常の棚に並ぶ |
| 未監査 | 自動検査だけ通った（依頼テーマはまずここ） | 「未監査（自動生成）」と明示。依頼者はすぐ見られる |
| 非公開 | 自動検査に不合格 | 出さない（fail-closed は維持） |

- 人手監査は、厳選したテーマ（トップに並べるもの）だけに行う
- 自動検査は今の機械的な検査（形式・孤立ノード・関係の端点など）に、D3 の分類率と D4 のテーマ外率を加える
- テーマ投稿フォームは、未監査の公開ができるようになった時点で出す

### D2. LLM の調達: 無料枠のまま

- Groq（`openai/gpt-oss-120b`）を主、Gemini の無料枠を予備にする。主が上限・障害のときは予備に切り替える
- 成功した分類はキャッシュし、作り直しで同じ組を聞き直さない
- 1 日の上限に当たったら、残りは翌日に続ける
- **トークン節約（R2-20、ブランチ `roadmap/r2-20-groq-budget`）**: 無料枠は 1 モデルあたり 200K トークン/日の移動窓（1 回あたり実測 約 1,450 トークン、gpt-oss は推論トークンも使う）。次のように使用量を減らす
  - 1 日上限の 429 でも、解除までが 10 分以内なら待ってから続ける（移動窓なので数秒〜数分で空く）。10 分を超える、解除時刻が不明、または 1 回の実行の待ち時間の上限（既定 20 分）を超えるときだけ打ち切る
  - gpt-oss には `reasoning_effort: "low"` と `max_completion_tokens`（1 回答 768、まとめて聞くときは 1 件増えるごとに +256）を送る。上限で切れた回答（`finish_reason: "length"`）は失敗として扱い、読まない。`PAPERPILOT_GROQ_REASONING_EFFORT`・`PAPERPILOT_GROQ_MAX_COMPLETION_TOKENS` で変更できる
  - 引用文の質問は BFS の後に最大 6 組をまとめて 1 回で聞く（`PAPERPILOT_CONTEXT_BATCH_SIZE`）。回答が壊れていたり一部の組が抜けていたりしたら、その組だけ 1 組ずつ聞き直す。キャッシュは組ごと
  - 引用文の質問は `openai/gpt-oss-20b` に先に聞き、120b を予備にする（`PAPERPILOT_GROQ_CONTEXT_MODEL`、`off` で無効）。Groq の料金表では 20b も 120b と別の行で 10 RPM・100 RPD・8K TPM・200K TPD（https://console.groq.com/docs/rate-limits 、2026-12-19 確認。10-10 の時点では 30 RPM・1K RPD だった〔#750〕。上限はモデルごと）。20b の答えの質は未評価なので、最初の再生成で確認する
  - 規則の結果で関係が変わりようのない組は LLM に聞かない（手順・アブレーションの文、3 件以上をまとめて引用し被引用論文を名指ししない文だけの組）
  - キャッシュの鍵を「質問の意味の版」（`CONTEXT_SEMANTIC_VERSION`・`CLASSIFY_SEMANTIC_VERSION`）と入力データにした（キャッシュ v4）。文言だけの修正では聞き直さない。質問・種類・入力の範囲を変えたときだけ版を上げる。v3 の鍵の答えも読み、v4 に移す
  - 1 回の実行（＝1 テーマ）で使えるトークンを 6 万までにする（`PAPERPILOT_GROQ_RUN_TOKEN_BUDGET`、0 で無効）。使い切ったら Groq を止め、予備（Gemini）か規則に回す
  - 見積もり（引用文の質問、最近の CI の件数、文字数÷4 でトークン換算）: GNN 19 回×1,450 ≈ 27.6K → 約 9.3K、ViT 26.1K → 約 9.8K、FA 27.6K → 約 10.8K（6 組で 1 回 約 3,600 = 1 組 約 600。上限いっぱいでも 1 組 約 690）。しかも 20b の枠を使うので 120b の枠はほぼ減らない。要旨の質問（GNN で 9〜12 回）は 1 回 約 1,450 → 約 1,150。GNN 全体で 42.8K → 約 21K（120b の枠は 約 12K）。変更のない組の再生成は 0

### D3. LLM が使えないとき: 公開を止めて知らせる

- 関係のうち LLM で分類できた割合が **8 割未満** なら、その生成は失敗として扱う。前の版を残し、公開しない
- 失敗は Actions の失敗として見えるようにし、本番の見張り（watchdog）でも知らせる
- 上限切れが原因なら、後で自動的に作り直す

### D4. テーマ外の判定方法: 調査してから決める

- 候補: OpenAlex の topics/concepts、論文の埋め込みの類似度、今の規則、およびこれらの組み合わせ
- 既存 4 テーマの候補論文に人手の正解を付け、精度・再現率・費用・CI での重さで比べてから決める（R2-4）

### D5. 人手監査の範囲: ノード＋強い主張の関係

- ノードは今どおり全件（20 件まで）テーマ内か判定する
- 関係は、`contrasts`・`supersedes` など強い主張のものを全件確認し、誤りがあれば不合格または修正
- 監査記録（`lineage-audit-fixtures-v1`）に関係の判定を加える
- **実装（R2-8）**: 強い主張は方針の `strong_relations`＝`contrasts`・`supersedes`・`extends`・`successor`（画面で系譜の線として見える 4 種類）。ノードの判定には `metadata_ok`（題名・年・著者・識別子が正しいか）と `note` を付けられ、`metadata_ok: false` は不合格。関係の `wrong` は `corrected_relation` があっても不合格（修正は反映しないので、作り直して監査し直す）
  - 監査の下書きは `apps/pipeline/src/lineage/quality/auditDraftCli.ts`。`draft --theme <slug> --out-dir <dir>` で日本語の監査シート（`.audit.md`）と判定欄が空の JSON（`.audit-pending.json`）を作る。監査者は JSON の `on_topic`・`metadata_ok`・`verdict`・`auditor`・`audited_at` を埋め、`import --draft <json>` で監査記録の 1 件に変換する（品質表の判定を試算して表示。`--write` で `lineage-audit-fixtures-v1.json` に追記）。第二審査の見立ては `suggestion` 欄にあり、監査者が `accept_suggestions_for_unset: true` にしたときだけ未記入の欄に使う
    - R2-29（2026-10-11）: シートの冒頭に「まとめ」（ノード・強い関係の種類と根拠の内訳、要確認の数、見立てをすべて採用したときに監査記録が合格するかの試算）を置いた。強い関係ごとに根拠（Semantic Scholar の引用文・arXiv HTML 本文の引用文・引用側の要旨・基礎文献リスト・題名の版）と確認用のリンク（arXiv HTML のページなど）を出し、引用文を使わない規則（基礎文献リスト・題名の版）には「引用文なし」の注意を付けない。掲載先が DBLP の会場キャッシュ（`dblp_venues.json`、`--dblp-cache`）と一致するノードは「（DBLP）」とリンクを付ける。第二審査の見立ては `suggest --draft <json> --from <suggestions.json>` で `suggestion` 欄だけに入れる（判定欄は触らない。下書きにない項目を挙げたファイルは拒む）

### D6. 関係の分類: API 中心、LLM は補助（2026-10-10 追加決定、根拠は [43](43-api-based-relation-evaluation.md)）

- すべての関係を Semantic Scholar の引用文・引用の意図・「影響の大きい引用」の印から規則（43 の v2）で分類する。根拠の引用文を一緒に残す
- LLM には、手がかりの語（「〜を基に」「〜と比べて」など）がある関係と、影響の大きい引用で手がかりがないものだけを聞く。渡すのは要旨ではなく引用文と被引用側の書誌
- LLM が使えなくても規則の分類が残るので、D3 の分類率は保たれる
- 表示は段階的に進める。まず今の種類名（extends・contrasts・baseline_only 等）に対応づけ、理由欄に引用文を出す（形式は変えない）。その後 `lineage-artifact-v2` で 5 種類（builds_on・compares_with・uses_resource・background・cites_unspecified）に切り替える
- Semantic Scholar の無料 API キーはユーザーが申請中（`PAPERPILOT_S2_API_KEY`）。キーがなくても同じデータが取れるが、共有枠で 429 になりやすい
- R2-24（2026-10-11）: テーマの生成は既定で LLM を使わない（`PAPERPILOT_LINEAGE_LLM=off`）。手がかりのない組は参考文献リストで確認した引用（`api_citation`、baseline_only）になる。下の「実装メモ（R2-24）」

### D7. テーマ外の判定: 埋め込みと語の一致の併用（根拠は [42](42-topic-relevance-evaluation.md)）

- 段階 1（基礎論文の一覧や共引用だけでの採用をやめる）と、段階 2（`bge-small-en-v1.5` の埋め込みと語の一致の組み合わせ）の両方を入れる
- モデルや推論が使えないときは語の一致だけに戻り、そのことを成果物の `meta` に記録する
- 入ったら方針の `theme_min_generated_at` を進め、古い規則の成果物を非公開にする

## 作業（40 の R2 を置き換える）

| # | 作業 | 状態 |
|---|---|---|
| R2-4 | テーマ外の判定方法の調査と比較（D4） | 調査済み（[42](42-topic-relevance-evaluation.md)。推奨は小さな埋め込みモデルと語の一致の併用。採否は 43 の結果と合わせて決める） |
| R2-5 | 公開の区分（D1）と監査範囲（D5）: 品質表・core の判定・web の表示・監査記録の形式 | 済み（2026-10-10 develop。Worker の `/api/health` に CORS を追加） |
| R2-6 | LLM の信頼性（D2・D3）: 予備の提供元、分類率の検査、失敗時の自動再実行、見張りへの追加 | 済み（2026-10-10 develop。Gemini のキーは未登録＝予備なしで動作） |
| R2-9 | 関係の種類分けを API（Semantic Scholar の引用意図・引用文など）で行えるかの調査 | 済み（43） |
| R2-10 | D6 の実装（API 中心の関係分類、表示は今の種類名＋引用文） | 済み（2026-10-10 develop。下の実装メモ） |
| R2-11 | D7 の実装（埋め込みによるテーマ外の判定） | 済み（2026-10-10 develop。段階 1＋段階 2、`meta.topic_gate` を記録。評価セットで本番の経路が P 0.87 / R 0.77 を再現。`theme_min_generated_at` はマージ時に進める。詳細は [42](42-topic-relevance-evaluation.md) の「組み込み（R2-11）」） |
| R2-12 | `lineage-artifact-v2`（5 種類＋根拠欄）と web の表示 | 一部済み: 契約（`schemas/lineage-artifact-v2.schema.json`）は 2026-09-18 に追加（`c3712766`）。分類は R2-10 で 5 種類の規則を今の種類名に対応づけた段階（D6 の「その後 … 切り替える」の前）。web 側は `apps/web/lib/lineage/v2/`（17 ファイル。2026-10-04 の Next.js への移植 `7e4103bc` と R2-83 の `8d745ad1`）にあり、v2 Focus View の表示対象は `lineage-pilot-index-v1.json` が 0 件（R2-83 の節）。公開中のテーマの `lineage.json` は 16 件とも v1 のまま（R2-74・R2-75 の節は v1 に任意項目を足す形）。本番データを v2 に移す時期は未定（design 41 に決定なし） |
| R2-7 | 依頼フォームの公開と、本番での依頼→未監査公開の通し確認 | 済み（R2-43 の節。2026-10-23 にフォームから依頼して公開の処理まで確認。R2-53 の節の 2026-10-25 にも画面からの依頼で公開） |
| R2-8 | 厳選テーマ（GNN から）の人手監査と「監査済み」公開 | 済み（2026-10-11。4 テーマを maintainer が監査し、本番で「監査済み」。シートは `docs/audit/`。作り直すと監査は無効） |
| R2-28 | 引用文の追加の出どころ（arXiv HTML）、Crossref の参考文献、DBLP の会場（[47](47-apis-and-oss.md) 推奨 1〜3） | 実装（2026-10-11、ブランチ。既定は off。下の実装メモ） |
| R2-31 | 第二審査（R2-29）の指摘: Shazeer ← Eigen の contrasts → extends、混ざった OpenAlex 記録（引用の年の逆転）と会議論文の年のずれ | 実装（2026-10-11、ブランチ `roadmap/r2-31-contrast-cue`。下の実装メモ） |
| R2-35 | 依頼テーマ（Low-Rank Adaptation）の品質: QLoRA の欠落と、埋め込みだけで入った古い別分野の論文 | 済み（2026-10-12 merge・本番反映。LoRA 74→75 論文、QLoRA 入り） |
| R2-32 | 会議の系譜を LLM なしで作り、テーマと同じ根拠・検査で公開する（13 会議・14 deep がすべて blocked だった） | 済み（2026-10-12 merge。ICML 2025 を未監査で公開: 138 論文・367 関係。他の会議は 1 つずつ作る） |
| R2-37 | 作り直しで公開中のテーマが非公開になる事故（2026-10-12、LoRA）の再発防止: 自動の作り直しの条件、regen と依頼の引数の一致、公開中より悪い版で置き換えない検査 | 済み（2026-10-12 merge。publish guard・`--match-published`） |
| R2-38 | `extends` の適合率: ベンチマーク・データセット・枠組み・道具・評価手順を「使う」引用文（we adopt / use / follow X）を継承と読まない | 済み（2026-10-12 merge。extends 適合率 0.63→1.00、監査済み 4 テーマは不変） |
| R2-39 | `extends` の手がかりの係り先: 複数の引用を含む文で別の論文に掛かる手がかり、自分の節・表への言及、第三者が主語の extend、公開モデル・学習データ・テンプレート・設定の利用、論文でない記録（"Open Source"）の節点 | 実装（2026-10-14、ブランチ `roadmap/r2-39-cue-target`。NeurIPS 2025 の extends 適合率 0.27→1.00、監査済み 4 テーマは不変。下の実装メモ） |
| R2-40 | 規則で決める強い関係は強い言い回しだけから（D-R2-40）: adopt / use / follow / based on / inspired by などの弱い言い回しでは `extends` にしない | 実装（2026-10-20、ブランチ `roadmap/r2-40-strict-cues`。CVPR 2025 の extends 適合率 0.28→1.00、ICLR 2025 0.17→1.00。公開ファイルは作り直していない。下の実装メモ） |
| R2-16 | 関係の根拠の厳格化 | 節に記載（下の実装メモ） |
| R2-21 | GNN の発展系の関係の取りこぼし | 節に記載（下の実装メモ。GNN の `lineage_relation_share` は 0.10 に届かず、数え方を変えるかは利用者が決める） |
| R2-22 | 強い関係の適合率 | 節に記載（下の実装メモ。手作業ラベルの適合率 0.60 → 1.00。MoE・FA は作り直すと非公開になる） |
| R2-23 | 引用文で裏付けられる強い関係の取りこぼし | 節に記載（下の実装メモ。S2 のキャッシュを 1 組 12 本に。ViT は未監査で公開、GNN・MoE・FA は非公開のまま） |
| R2-24 | LLM なしの系譜生成 | 節に記載（下の実装メモ。テーマの既定を LLM なしにした。workflow は `PAPERPILOT_LINEAGE_LLM` で切り替え） |
| R2-25 | 公開の構造検査を「割合」から「本数」へ | 2026-10-11。`lineage_relation_share` をやめ `lineage_relation_count` に替えた。ユーザーの判断で「根拠付きの強い関係が 3 本以上」案を承認 |
| R2-26 | 要旨の出典・ライセンスと別論文の要旨 | 2026-10-11。詳細は design 51 §9 |
| R2-42 | 強い関係の誤り 3 型 | 反映（2026-10-23。ICCV 2025 と EMNLP 2025 を作り直し、ともに未監査で公開中。残る誤りは WebAgent-R1 ← WebRL の 1 本＝既知の漏れ） |
| R2-43 | サイトから入力した分野の家系図 | 実装（2026-10-23。RAG をフォームから依頼して確認。ユーザー承認で `theme_min_lineage_edges` = 0 に。論文の選び方・OpenAlex の記録の誤りなどは未対応で次の作業） |
| R2-44 | OpenAlex の記録の誤りを S2 で直す | 2026-10-23。arXiv id を持つ論文だけが対象。未対応: 論文の選び方、失敗した依頼の再入力 |
| R2-45 | 低インパクトの末端を落とす | 2026-10-23。`pruneLowImpactLeaves` を弱い入り口・古い論文の検査の後に 1 回だけ掛ける。監査済み 4 テーマは変わらない |
| R2-46 | 実験の道具の説明は拡張ではない | 2026-10-24。`EXPERIMENT_TOOL` に当たる文を `experiment_tool`（`phrase_usage`）に。基礎文献リスト由来の拡張の扱いは未決定 |
| R2-47 | 失敗した依頼を画面に出し、再依頼できるようにする | 実装（2026-10-24。`apps/api/src/lib/run-status.ts`。API の 267 本が通過。Worker のデプロイを伴う） |
| R2-48 | 深さ 1 で終わる分野を減らす・重複で全体を落とさない | 2026-10-24。自動拡張の下限 15 → 30 は実測で 47.6 分かかり取りやめ（R2-49 へ）。重複で落ちる辺だけを落として作成は続ける（`dropEdgesOfMergedNodes`） |
| R2-49 | 先に出して、あとで広げる | 2026-10-25。`upgrade` ジョブが `expand=true` で配信し直す。実測（RLHF）で R2-50（`--defer-sparse-expansion`）を追加。#606（2026-12-02）で on-demand の最初の実行にも `--match-published` |
| R2-51 | 取得結果を実行間で使い回す | 2026-10-25。`actions/cache` の復元・保存を分け、鍵は `upstream-fetch-cache-v1-<run_id>-<attempt>`。テスト `r2-51-fetch-cache.test.ts` |
| R2-52 | S2 に届かなかった展開を、待ってから取り直す | 2026-10-25。`S2Expansion.relatedPatiently`（45 秒・90 秒で 2 回まで、待ちの合計は 8 分まで）。CLI では既定でオン |
| R2-53 / R2-54 | 改善ループの 1 周目（Contrastive Learning） | 2026-10-25。R2-53（著者年の引用群に対する対比）は R2-55 の節で取り消し。R2-54（拡張版の `generate` を 60 分に）は維持 |
| R2-55 | R2-53 の取り消しと、記法の型（改善ループの 2 周目） | 2026-10-26。R2-53 を取り消し（`namedOnlyInAuthorYearGroup` を削除）。`USAGE_NOUN` に `notation(s)`・`terminology` を追加。公開中の強い関係 92 本の差分は IPO ← DPO の 1 本 |
| R2-56 | 数え方の対比は強い関係にしない（改善ループ 4 周目、#445） | 2026-10-29。`MEASUREMENT_CONTRAST` を比較（`compares_with`）にした。RAG の強い関係 0 は取得漏れではなかった。公開中の強い関係 93 本の差分は DyLoRA ← LoRA の 1 本だけ |
| R2-57 | S2 の「影響大かつ方法論」の印を表示に使う（#444） | オーナー判断: 選択肢 1、2026-10-29。辺に `s2_signal: "influential_methodology"` を付け表示だけに使う。lineage 1364・system 63・web 1150 通過。公開済みの分野は作り直すまで印が付かない |
| R2-58 | 強い関係の正解付き集合と、適合率の回帰テスト（#455） | 2026-11-01 に `strong-edge-gold-v1.json` を置いた（93 本: 正しい 72・誤り 5・判定不能 7・基礎文献の規則 9）。引用文で確かめられた 84 本の適合率 0.935。`strongEdgeGold.test.ts`。残る穴: 基礎文献の規則による 9 本 |
| R2-59 | 依頼中の進み具合を実測の工程で表示する（#457） | `/api/themes/status` が工程 `stage` を返す（`run-stage.ts`）。画面は 6 段。再測定（2026-12、#665）: Semantic Segmentation は依頼から公開まで約 11 分 |
| R2-60 | 家系図の線の重なりを減らす（#459） | `lib/lineage/edge-style.ts` で線の層を引用のみ → 強い関係 → 本流の順に重ねる。Speculative Decoding（41 論文・227 辺）の実画面で確認 |
| R2-61 | 家系図の上向きの線を減らす（#461） | `planYearLines` で行の順を関係のある辺に合わせ、`edgeAnchors` で線のつなぎ方を変え点線で示す。Speculative Decoding 227 辺のうち 51 本が上向きだった |
| R2-62 | 本番レビュー 1 周目（#463） | 対立を初期表示、家系図を先に、スマホで 1 枚/行、`wideSpanNotice`。`e2e`・`lighthouse` の `cancel-in-progress` を PR のときだけに。シード選びを ML の会場に寄せる案は保留 |
| R2-63 | 本番レビュー 2 周目（#463） | 1 周目の反映を本番で確認。`tidyTitle`（LaTeX を Unicode に）、「閉じて図へ戻る」、「根拠: 引用文が中心」 |
| R2-64 | e2e WebKit の予算（#466） | 操作テストを標本（監査済み全件 + 最大の未監査 + 最新の未監査）に限り、描画の smoke は全テーマで維持。上限は 40 分のまま |
| R2-65 | 最大のカタログの TBT（#469） | `yieldToMain` で長いタスクを分け、最初の描画は 12 行。手元の計測で 59〜79ms → 13〜21ms。予算 600ms は変えない |
| R2-66 | 曖昧なテーマ名の種の範囲（#473、ユーザー決定: 選択肢 2） | `meta.seed_scope` を書き、範囲外の調査論文・候補を除く。再測定 1 では規則が一度も働かず、少数だけ小分野を補く対処 |
| R2-67 | 1 つのテーマ名に 2 つの系統（#483） | `lib/themes-families.ts` の `detectFamilies`（種を外して 5 本以上かつ 10% 以上の塊）。ページは系統の切り替え。パイプラインと公開データは変更なし |
| R2-68 | S2 に届かなかった組にも arXiv HTML（#485、ユーザー承認 2026-11-04） | arXiv HTML の補完を `fetch-failed` の組と `no-id` にも広げる。返すのは引用文つきの強い関係だけ。規則・公開基準は変えない |
| R2-69 | S2 の回路遮断（#487） | 3 回続けて諦めたら 10 分間は要求を即座に失敗させる（`S2_BREAKER_GIVE_UPS`・`S2_BREAKER_COOLDOWN_MS`）。R2-52 の意図的な再試行は `probeBreaker()` で遮断中も 1 件 |
| R2-70 | 改題された学会版を preprint にまとめる代替規則（#498） | 代替規則 `versioned-title-v1` を `TitleIdentity` に追加。追記（#637、2026-12-06、オーナーの「推奨で進めて」）: 版番号と「姓, 名」形式の著者にも対応 |
| R2-71 | 手がかりの語が同じ系統の別の名前にかかる誤り（#505、オーナー決定 2026-11-12: 案 1・案 2 の両方） | 規則を狭めた（案 1 (a)〜(c)、案 2 (a)・(b)）。`test/lineage` 1,413 件成功。旧い規則（pre-#505）を照合用に並べて残す |
| R2-72 | 強い関係の誤りの型を 3 つ狭める（#586） | Prompt Tuning の強い関係 8 本のうち 3 型を規則で狭めた。公開済み 86 本のうち変わるのは Prompt Tuning の誤り 3 本だけ |
| R2-73 | 独立な再読で見つかった誤りの型 2・3・4・6 を狭める（#588） | 型 2・3・4・6 を狭めた。型 5 と監査済み GNN の 2 本はユーザー判断のため手を付けない。公開への反映（2026-11-30 時点）: NeRF 3/3・Prompt Tuning 1/1 は反映済み、State Space Models の 3 本は未反映（#588 でユーザー判断待ち） |
| R2-73b | 型 5 を規則で狭める・SSM の 2 系統テストを合成データにする（#588、D8:A） | オーナー判断 D8:A（2026-12-04）に基づく。再生で変わったのは 0 本（バイト一致）。公開内容はこのマージでは変わらない（SSM の作り直しは別、#588） |
| R2-73c | 評価結果の報告の仕方の違いを対比として読まない（#663・#588、D8:A） | `REPORTING_CONTRAST`。再生で変わったのは BlackMamba ← Mamba の 1 本だけ。公開内容はこのマージでは変わらない |
| R2-73d | 学習スケジュール・ハイパーパラメータの違いを対比として読まない（#710） | `SETTING_SUBJECT_CONTRAST`・`HYPERPARAM_OPTIMUM_CONTRAST`。再生で変わったのは KD の 2 本だけ。KD は 2026-12-11 にユーザー判断で作り直し済み（強い関係 17 → 14） |
| R2-74 | citation 詳細（データ）（#592） | 辺に任意の `citation` オブジェクトを追加（データ側だけ。表示は決定 D1 待ち）。公開データは作り直していない。追記（2026-11-30）: Prompt Tuning が項目付きになった |
| R2-75 | 話題外の指標の置き換えと、手で付ける「隣接分野」の印（#594、D9:A） | オーナー判断 D9:A（2026-12-04）。指標を「読んで判定した話題外の本数（型別）」に置き換え、`field_note: "adjacent"` を追加。(a)・(b) は精度 0.9 以上が出るまで入れない |
| R2-76 | dataset/benchmark 論文を家系図から外す（#671） | オーナー依頼 2026-12-06。`datasetPapers.ts::datasetPaperReason`。再生で外れるのは 4 テーマ 12 本、監査済み 4 テーマは 0 本。公開データはこのマージでは変わらない |
| R2-77 | 分野に影響の大きい論文の取りこぼしを防ぐ（#674） | オーナー依頼 2026-12-06。`theme/influentialClassics.ts`（`addInfluentialClassics`）。公開データは作り直していない（Semantic Segmentation は次の作り直しから 6 本）。監査済みテーマが変わる案 (a) はオーナーの判断に回す |
| R2-78 | 引用の働き（`citation.function`）の精度を手で測る（#673、#592 の続き） | 測定だけ（表示は変えない）。`surveyed` 1.000・`builds_on` 0.950・`contrasts` 0.933 は「出す」、`compares` 0.667 は「控えめ」、それ以外は「出さない」。判定者は 1 人。PR #675（R2-79 の節） |
| R2-78b | 引用の働きの精度を上げる: 誤りの型ごとにラベルを外す規則と、表示層の表（#681、#673・#592 の続き） | `citationFunctionVeto` でラベルを外すだけ。層の表 `CITATION_FUNCTION_TIERS`（2026-12-06）。hide の働きはパイプラインが書かない。残り: 標本を増やして二人目の判定で測り直す。続き（#684 タスク 1）は下の節 |
| R2-79 | 引用の働きを線の描き分けに使う（#679、#592 の続き、表示だけ） | 層の表は R2-78b の `tiers.ts` ひとつだけ。ひとつの門 `citationFunctionDisplay`。残り: 精度は 1 人の判定・小さな標本（Wilson 下限は 0.5 台） |
| R2-80 | 短い題名の preprint / 学会版を安定 ID と著者の錨でまとめる（#706） | 規則 `short-title-anchored-v1`（`dedup.ts`）。公開データはこの PR では変わらない。作り直しは 2026-12-11 にユーザー判断で完了（強い関係 17 → 14）。続き（#1081）: 著者 1 人の論文（`short-title-solo-author-v1`）、公開前の検査（G2）、何年も後の再掲（`reprint-all-authors-v1`） |
| R2-81 | 基礎文献リスト由来の extends を「基礎文献として引用」と別表示する（#715、表示のみ・web） | オーナー承認 12/11。実装は PR #716（Opus レビューを受けて改訂）。節には「マージはオーナー判断」とある。R2-83 の節はこれを「v1 に入れた」と記す |
| R2-82 | 作り直しによる家系図の揺れを無くす: S2 の intents を重複のない昇順に固定する（#778・#807） | PR #807 を 2026-12-20 12:55 JST にマージ（`canonicalIntents`。公開中で辞書順でない辺は 249 → 0。コードだけ）。残りの揺れは #810 に引き継ぎ（PR #825 は 2026-12-21 にマージ）（#810 の (b) の原因は 2026-12-23 に特定: 話題の門の境目の論文が埋め込みの計算法の差で入れ替わる。#902・#870。(a) の sha の固定はオーナー判断のまま） |
| R2-83 | v2 Focus View で基礎文献由来の extends を控えめに表示する（#721・PR #737、表示のみ・web） | マージ 2026-12-15 21:15 JST（merge `2c994591`）。8 ファイルすべて `apps/web`。v2 Focus View の表示対象は `lineage-pilot-index-v1.json` が 0 件 |
| R2-84 | S2 展開キャッシュに有効期限 30 日を付ける（#533・PR #738） | マージ 2026-12-15 23:29 JST（merge `c11332c5`）。4 ファイル。公開基準・関係判定・`data/` は変更なし |

※ R2-6 の続き（#711・#720・#750）と R2-78b の続き（#684 タスク 1）は、それぞれ既存の R2-6 の行と R2-78b の行に属する。

## 実装メモ（2026-10-10）

- **分類率（D3）の定義**: 関係のうち、根拠のある分類（LLM・Semantic Scholar の引用意図・引用文のパターン・題名の版・基礎論文の一覧）の割合。年と引用だけからの推測（`citation_heuristic`・`year_cite`）だけを「未分類」と数える。根拠の出どころを問わないので、関係の分類を API に切り替えてもそのまま使える
  - 生成時: 8 割未満なら書き出さず、終了コード 5 で失敗（`--min-classified-rate`、方針の `theme_min_evidence_classified_rate`）。上限切れが原因なら `regen-pending.json` に記録し、`regen-retry.yml` が毎日作り直す（最大 5 回。起動は 2026-12 から Worker の cron の 00:30 UTC、下の「R2-6 の続き（#711）」）
  - 品質表でも同じ値を `evidence_classified_rate` として検査する（公開済みの古い成果物にも効かせるため）
- **`generator_current`**: 方針の `theme_min_generated_at`（いまは 2026-10-10T05:00:00Z、R2-2d の規則が入った時刻）より前に作られたテーマは公開しない。生成の規則を大きく変えたら、この時刻を進める
- **初回の結果**: 未監査で公開 2（graph-neural-network・mixture-of-experts）、非公開 2（vision-transformer は分類率 45%、flash-attention は古い規則での生成）。監査済みは 0（R2-8 で GNN から）

## 実装メモ（R2-10、D6 の段階 1）

- **流れ**（`apps/pipeline/src/lineage/theme/s2Relations.ts`）: 関係ごとに、引用する側の論文の Semantic Scholar 参考文献（`/paper/{id}/references`、`contexts,intents,isInfluential`）を引き、規則 v2（`classify/apiRelations.ts`。評価と同じコード）で分類する。基礎論文の一覧と題名の版（`foundational_allowlist`・`title_version`）は今までどおり先に決まる
  - 手がかりの語（〜を基に・〜と違い・〜より良い・データを使う、結果表の行）があるか、`isInfluential` で文脈がある関係だけ LLM に聞く。渡すのは引用文（最大 4 文）と被引用側の題名・著者・年（`llm/contextPrompt.ts`、`relation-prompt-v3-context`、R2-16 で v4）。要旨の prompt（`relation-prompt-v2`、R2-16 で v4）
  - 種類名への対応: builds_on→`extends`、compares_with は「〜と違い」の語が被引用側だけを指す（引用文が 1 本だけを引いている）ときか LLM が対比と答えたときだけ `contrasts`、それ以外の compares_with・uses_resource・background→`baseline_only`
  - S2 に引用文も意図もない関係（`cites_unspecified`）と、S2 が引用側を知らない関係は今までの道（`--llm-strict` なら要旨の LLM、使えなければ年と引用の推測＝未分類）
  - LLM が使えないときは規則の結果が残る。来歴の方式は `s2_context_rule`（契約・JSON Schema・web の閉じた集合に追加。分類率では「分類済み」）。理由欄は日本語の一文＋引用文（240 字まで）
  - 無効にするときは `PAPERPILOT_S2_RELATIONS=off`
- **S2 のキャッシュ** `data/state/lineage-cache/s2_references.json`（regen-themes.yml が classifications.json と一緒に昇格。theme-on-demand は昇格しない）
  - 形: `entries[<引用側のグラフ id>] = { s2: <S2 に問い合わせた id（ARXIV:… / DOI:… / S2 id）。null は S2 にない論文>, fetched_at, pairs: { <被引用側のグラフ id>: { i: intents, c: 引用文（最大 4 文×400 字）, f: isInfluential } | null（S2 の参考文献に無い） } }`
  - 生成で実際に聞いた組だけを残す（参考文献を全部残すと 1 本約 40 KB になるため）。90 日（S2 にない論文は 14 日）で期限切れ。ほかの組が必要になったら、その回に 1 度だけ取り直して足す
  - 読み方の例: `jq '.entries["openalex:W…"].pairs' data/state/lineage-cache/s2_references.json`
  - 速さ: 鍵なし 1.1 秒に 1 回、鍵（`PAPERPILOT_S2_API_KEY`、`x-api-key`）あり 1.25 秒に 1 回（#555。鍵の上限は全エンドポイント合計で 1 秒に 1 回なので余裕を持たせる）。429 は `Retry-After` か 2〜60 秒の指数で待ち、6 回で諦める。**鍵ありの 429 だけは**、S2 の絞りは間隔を広げても減らない（CI 実測 #570: 1.25/2.5/5 秒で 65/40/55%）ので、1→2→4→8 秒（上限 8 秒）の指数で最大 12 回まで再試行する（5xx は 6 回・2〜60 秒のまま）。被引用数・要旨補完の `/paper/batch`（requestWithRetry 経由）も、鍵ありの 429 は同じ 1→2→4→8 秒の指数にし（回数・期限は不変）、要旨補完の再試行も共有 pacer を通す（#570 の続き）。諦めた回は「S2 データなし」扱い、キャッシュしない）
- **見積もり**（R2-9 のキャッシュで今の 4 テーマの関係を置き換えた場合）: LLM が動けば分類率はどれも 100%。LLM が止まっても flash-attention 80%（4/5）、graph-neural-network 83%（29/35）、mixture-of-experts 92%（11/12）、vision-transformer 91%（99/109）で、D3 の 8 割を満たす。LLM の呼び出しは 1 テーマあたり 2〜31 回（引用文の prompt 1〜21、要旨の prompt 1〜10）

## 実装メモ（R2-16、関係の根拠の厳格化）

第二審査（`ERROR_PATTERNS` 2・3・4・7・8・9）と UX 確認（P1-4・P1-5）で見つかった誤りを、引用文の扱いで直した。

- **規則 v3**（`classify/apiRelations.ts::classifyApiRelationV3`、本番の `classifyS2Pair` が使う。v1・v2 は評価用に残す）。引用文を 1 文ずつ見る
  - 使える文だけを見る（`classify/citedTarget.ts`）: 参考文献の行（`[17] Tri Dao, …`）、番号だけの文（`[19, 41].`）、40 字未満、番号を除いて英字 25 字未満は捨てる
  - その文が被引用論文を指すかを決める: 題名の前半（コロンの前）・その頭字語（PVT）・最初の単語（Swin）・第一著者の「et al.」、または推定した参考文献番号（参考文献の行、名前の直後の番号、1 本だけを引く文の多数決）が文にあれば「名指し」。1 本だけを引く文も被引用論文を指すとみなす。3 本以上を引いて名指しのない文、別の番号だけを引く文は「背景」まで
  - 否定の手がかりを先に見る: 実験設定の踏襲（`we follow [x] and train …`、`following [x], we use …views`、`same setting as`）、`for (a) fair comparison`、アブレーション（`we also try … in [11]`）、比較語（outperform・surpass・compared with）。これらは `compares_with` か `uses_resource`（どちらも `baseline_only`）で、`builds_on` にはならない
  - 継承の手がかりは引用側が主語のときだけ（we・our・「this paper/work」で始まる文）。`adapted from`・`built upon`・`based on`・`extends` を受け身でも拾い、S2 の意図より優先する（Swin → Video Swin は extends）
  - 比較語は被引用論文を名指ししていれば一人称がなくても比較とみなす（`outperforming PVT-Small [34]`）
  - 「意図＝methodology かつ influential」の弱い規則は、被引用論文を名指しする文があるときだけ
- **contrasts**: 規則で「〜と違い」が被引用論文を名指しする（または 1 本だけを引く）文にあるときだけ。引用文の LLM が対比と答えても、規則側にその手がかりがなければ `baseline_only`。要旨だけの LLM・unarXive の文型・推定の contrasts は `relationGuard` で `baseline_only` に直す（規則 0）。サーベイ・データセットの端点の規則はそのまま
- **引用文の表示**: 規則を発火させた文で、被引用論文を指す文だけを出す。発火した文が出せないとき・背景の規則で該当する文がないときは「被引用論文を特定できる引用文はない。」と書く。引用文の LLM には使える文だけを渡す
- **理由欄**: 規則の理由は題名の短い名前（コロンの前、無ければ 32 字まで）で書く。LLM の理由の「A」「B」「論文 A」「B (名前)」は短い名前に置き換える（`titleizeRationale`）。基礎文献の理由は日本語で、ファイル名を出さない
- **prompt**: 要旨の prompt は `relation-prompt-v4`（contrasts を候補から外す・サーベイは baseline_only のみ・題名の短い名前で書く・例も名前入り）。会議・深掘りの系譜も同じ prompt なので同じ版にした。引用文の prompt は `relation-prompt-v4-context`（両論文の短い名前を渡し、A/B と書かないよう指示）。キャッシュの鍵は prompt 本文の hash と版を含むので、古い答えは使われない
- **基礎文献リスト**: 引用の記録（S2 の意図・引用文）がある組には使わない。BFS では S2 が先（R2-13 から）で、`deriveRelation` でも意図か引用文があればリストの extends を出さない
- **引用と年代だけの推定（`citation_heuristic`）**: 関係を `successor` から `baseline_only` に変えた。契約の関係には「未分類」がなく、`successor` は研究の流れの継承を主張してしまう（Swin → ConvNeXt は競合なのに後継と表示された）。`baseline_only` は「引用しているが継承は主張しない」最も弱い値で、理由欄は「関係の種類は未分類」と書く。分類率（D3）は方式で数えるので変わらない
- **総説の判定**: 掲載誌でも判定する（ACM Computing Surveys、IEEE Communications Surveys & Tutorials、IEEE Signal Processing Magazine、Foundations and Trends、Annual Review of、Nature Reviews など）
- **公開中の 4 テーマでの試算**（S2 キャッシュのみ、LLM なし。`data/published` は書き換えない）: 第二審査で指摘された関係のうち、この作業の範囲の 31 本で正しいものが 5 本 → 31 本。範囲外の 3 本（PVT v2 の版検出、改訂版による逆向き 2 本）は別の作業。contrasts 2 → 0、successor 6 → 1（残りは要旨 LLM の LINE → SDNE）、英語の基礎文献の理由 14 → 0、A/B だけの理由 11 → 0、番号だけの引用文 2 → 0。R2-9 の手作業ラベル 79 本では、builds_on の適合率 6/12 → 4/6、完全一致 60 → 61

## 実装メモ（R2-21、GNN の発展系の関係の取りこぼし）

GNN の系譜（36 ノード・143 辺）が `lineage_relation_share` 0.063（基準 0.10）で止まった。辺を 1 本ずつ見て、規則の取りこぼしを直した。基準は緩めていない。

- **原因の内訳**（143 辺）
  - 総説が引用する側の辺が 43 本ある。`citing_survey` の規則で必ず `baseline_only` になる
  - S2 の組がない辺が 25 本ある。うち 14 本は OpenAlex の誤ったレコード「Advances In Deep Learning On Graphs (GSP'18 Workshop)」(W2964321699) につながる。これは Defferrard の講義資料に ChebNet の被引用 4,973 件が誤って統合されたもので、S2 では引けない。「Identifying Resilient Communities in Road Networks」(2025, 被引用 1,570) も同じく怪しい
  - 正規の起点どうしの辺が欠けている。GAT → GCN と GraphSAGE → GCN がない。OpenAlex の GAT（W2766453196、Cambridge のリポジトリ版）の `referenced_works` に GCN が入っておらず、S2 の参考文献を見るのは OpenAlex の参考文献が空のときだけ（R2-13）だから
  - 引用文が S2 の側で別の文献に付いている例が多い（GCN ← GNN 2009 の「we consider a two-layer GCN」など）。S2 の methodology 意図だけでは、GNN では手作業の 8 本中 0 本が継承だった。v2 で弱い規則を外した判断はそのまま正しい
  - 公開中の発展系の関係 9 本のうち、手作業で正しいと見たのは VGAE ← GCN の 1 本（ARMA ← CayleyNets は判断保留）。誤りは、引用文の LLM が背景・比較・利用の組を extends にしたもの（過平滑化 ← GCN、GAT ← MoNet、GraphLIME ← GraphSAGE、DGCNN ← DCNN）と、要旨の LLM の 2 本（GAT ← PATCHY-SAN、ARMA ← MoNet の successor）
- **規則の修正**（`classify/citedTarget.ts`、`classify/apiRelations.ts`。v3 の中だけで、v1・v2 は変えない）
  - 著者名の書き方を別名に足した。2 人なら「Kipf and Welling」「Kipf & Welling」、3 人なら「Hamilton, Ying, and Leskovec」。「Hamilton, William L.」のような「姓, 名」の形も読む。前は第一著者を「L.」と読み、別名が空になっていた
  - PDF の取り出しで分かれたアクセントをたたむ（「Veliˇckovi´c」→「Velickovic」）
  - 手法名を引用文から読む。被引用論文自身の引用の直前に書かれた名前の形の語を、その組の別名にする。例は「GCN (Kipf and Welling 2017)」「GraphSAGE (Hamilton, Ying, and Leskovec 2017)」、推定番号が 16 のときの「GRAPHSAGE [16]」、「network (GCN) [4]」。題名に手法名のない手法論文（GCN・GraphSAGE・GAT・DiffPool）が多いため。GNN・CNN・MoE などの総称は使わない
  - 適合率のための歯止めを入れた。著者の引用に a/b 付きの年（「Hamilton et al. (2017b)」）があるとき、同じ文に同じ著者が別の年で出るとき（「Kipf & Welling, 2017 … 2016」）は名指しとみなさない。文が引く 1 本が別の著者の著者年引用（S2 が別の文献に付けた文）なら「single」でなく「other」にする
  - 継承の手がかりを足した。「… GCN [21] and DCNN [3] … as particular instances of our approach」（MoNet が先行手法を一般化する）、「our framework subsumes …」、「we use the “mean” variant of GraphSAGE [16]」。「our work … a particular instance of MoNet」は向きが逆なので拾わない
- **試算**（S2 キャッシュと引用文 LLM のキャッシュのみ。新しい LLM 呼び出しなし、`data/published` は書き換えない。公開中の各辺を `deriveS2Relation` に通し直す使い捨てのスクリプトで計算）
  - 4 テーマのうち変わったのは GNN の 1 本だけ。MoNet ← GCN が baseline_only から extends になった（規則 `phrase_build`、引用文は「Such a construction allows to formulate previously proposed … GCN [21] and DCNN [3] on graphs as particular instances of our approach.」）。本番では手がかりのある組なので引用文の LLM にも聞く
  - 割合は GNN 0.063 → 0.070、MoE 0.267、ViT 0.265、FA 0.204（3 テーマは変わらない）。規則の builds_on は GNN 8 → 9 で、ほかのテーマは同数
  - GNN の手作業 30 本（継承 5、継承でない 25）での結果。公開の関係: 適合率 1/7 → 2/8、再現率 1/5 → 2/5。規則だけ: 適合率 2/6 → 3/7、再現率 2/5 → 3/5。増えた誤りはない
- **残る課題**（この作業の範囲外）
  - GNN が 0.10 に届かないのは本当に根拠がないため。数え方を変えて通すことはしなかった。総説が引用する側の 43 本を分母から外すと、ちょうど 10/100 = 0.100 で通る。ただしこの 43 本は規則上いつも `baseline_only` になるので、外すこと自体は筋が通る。それでも、今の発展系の関係はほとんどが LLM の誤りで、外せば誤りの多い系譜が公開されてしまう。変えるなら利用者が決める
  - DiffPool ← GraphSAGE は規則では extends。しかしキャッシュにある引用文 LLM の答え（gpt-oss-20b、「GraphSAGE 実装をベースに利用」）が baseline_only に上書きしている。LLM が誤って extends にする組も 4 本ある
  - 弱い規則（methodology 意図 + influential + 名指し）は FA で誤りが多い（Performer ← Sparse Transformer・Reformer・Longformer、FlashAttention ← Longformer・SMYRF）。FA の 0.204 は、この誤り 5 本を除くと約 0.11 になる
  - 起点どうしの辺の欠けは、OpenAlex の参考文献が空でなくても S2 の参考文献で補えば直る（S2 への問い合わせは増える）。OpenAlex の誤ったレコードは、同一性の検査で落とせば直る

## 実装メモ（R2-22、強い関係の適合率）

D5 の原則を生成側で守るようにした。**強い関係（extends・successor・supersedes・contrasts）は、被引用論文を名指しし、継承・置換・対比の手がかりの語を含む引用文で裏付けられるときだけ出す。それ以外は `baseline_only`（参照（背景））にする。** 公開の基準（`theme_min_lineage_share` 0.10 など）は変えていない。

- **評価用の手作業ラベル**（`apps/pipeline/test/fixtures/lineage-eval/relation-precision-r222.json`、58 本）: 4 テーマで公開中の強い関係すべて（R2-8 の監査の下書きの判定と R2-21 の GNN の手作業）と、規則の難しい例。各辺に S2 の引用文・意図、キャッシュにある引用文 LLM の答え、正解（強い関係として正しいか・引用文で裏付けられるか・引用文）を持つ。`relationPrecisionR222.test.ts` が本番の経路（`deriveS2Relation`＋`guardRelation`）で全件を再判定する
- **規則 v3 の変更**（`classify/apiRelations.ts`・`classify/citedTarget.ts`）
  - 弱い規則（S2 の methodology 意図 + influential + 名指し）は `builds_on` にしない（`background`、規則名 `intent_methodology_influential` は残す）。FA で関連研究の列挙・限界の指摘・実験設定の踏襲を extends にしていた（Performer ← Sparse Transformer・Routing Transformer・Longformer、FlashAttention ← Longformer・SMYRF）
  - 実験設定の踏襲を否定の手がかりに足した: 「model as in Child et al.」（モデルの大きさ・層数の写し）、「hyperparameters directly from [10]」、「subsample … following Hamilton et al.」。「Following [x], we report/accuracy/results」も踏襲
  - 被引用論文が「[8, 15]」のように他の文献と同じ番号の組でしか示されない文の継承の語は数えない（MoCo v3 ← ViT の「based on Siamese networks」）。版の系列名（「FlashAttention algorithms … [2, 3, 4]」で FlashAttention-2）は名指しとみなす
  - 継承の手がかりを 2 つ足した: 文頭の「Following [39], we place the MoEs …」（V-MoE ← GShard。元の規則は大文字の F を拾えなかった）、「Motivated by the Swin Transformer’s [19] success, we propose …」
- **LLM は確認か格下げだけ**（`theme/s2Relations.ts::mergeContextAnswer`）
  - 引用文の LLM は、規則が出した extends / contrasts を確認する（LLM の答えを使う）か、`baseline_only` に下げることしかできない。規則に手がかりがない組の extends は出さず、規則の辺の理由欄に「引用文の LLM は extends と判定したが…採らない」と書き残す。規則の結果が強い関係でない組は LLM に聞かない（省略の理由 `no_strong_claim`。オフラインの再実行で、キャッシュにない問い合わせが 40 → 6 に減る）
  - 規則の extends を LLM が下げてよいか: データで決めた。公開中の 3 例のうち、LLM が「被引用論文の話で、利用・比較だ」と読んだ 2 例（Hash Layers ← BASE「architecture … and hyperparameters directly from [10]」、VR-GCN ← GraphSAGE「subsample … following Hamilton et al.」）は下げて正しく、「被引用論文の話ではない」と答えた 1 例（DiffPool ← GraphSAGE「We use the “mean” variant of GRAPHSAGE [16]」）は誤り。そこで、`refers_to_cited=false` の格下げは、引用文が被引用論文を語（題名・頭字語・著者・手法名）で名指ししているときは無視する。番号だけで示しているときは受け入れる（S2 の付け違いがありうるため）
  - LLM の理由が自分の関係と矛盾する文（extends なのに「対照的にする」）のときは、関係は LLM のまま、理由は規則の文に置き換える
- **要旨だけの LLM などの強い関係**（`theme/relationGuard.ts` 規則 3）: extends・successor・supersedes・ablation は、`s2_context_rule`、引用文の LLM、`title_version`、`foundational_allowlist` のときだけ残す。要旨だけの LLM・`intent_map`・unarXive の文型・推定は `baseline_only` にし、理由欄に元の判定を残す（「引用文の裏付けがないため extends を baseline_only に補正（要旨だけの LLM の判定は参考として残す）。元の判定: …」）。基礎文献リストは引用の記録がない組にしか使われず、ViT の 5 本は監査の下書きですべて正しかったので例外として残した
- **A/B の残り**（`citedTarget.ts::titleizeRationale`）: 「Bは」「のAを」のように仮名・漢字に接した A/B を置き換えていなかった（仮名も Unicode の文字なので「語の一部」と判定していた）。ラテン文字・数字・「_」「-」に接するときだけ語の一部とみなす
- **誤って統合されたレコード**（`theme/nodeIdentityGuard.ts`、`build.ts` で辺の確定後に適用、結果は `meta.suspect_records`）
  - 落とす: 題名が催し・資料（workshop・tutorial・lecture・slides・talk など）か、置き場が Zenodo / Figshare で、かつ被引用が 500 以上。または S2 の被引用数が分かっていて OpenAlex がその 5 倍超かつ 300 超多い。起点（focus）は落とさず印だけ
  - 印だけ: 出版から 2 年以内で年 1,000 件以上引用されている論文
  - GNN では「Advances In Deep Learning On Graphs (GSP'18 Workshop)」（W2964321699、ChebNet の 4,973 件）を落とし、その 14 本の辺も消える。「Identifying Resilient Communities in Road Networks」（2025、1,570 件）は印だけ。S2 の被引用数はまだ生成に渡していない（下の残る課題）
- **試算**（S2 キャッシュと引用文 LLM のキャッシュのみ、新しい LLM 呼び出しなし、`data/published` は書き換えない。使い捨てのスクリプトで公開中の各辺を通し直し、品質表と同じ `themeGateChecks` で判定）

| テーマ | 強い関係 公開中 → 後 | lineage_relation_share 公開中 → 後 | 分類率 | 今の基準での公開 |
|---|---|---|---|---|
| graph-neural-network | 9 → 3（143 → 129 辺） | 0.063 → 0.023 | 0.888 → 0.953 | 非公開のまま |
| mixture-of-experts | 16 → 3 | 0.267 → 0.050 | 0.850 → 0.850 | 未監査で公開 → 非公開 |
| vision-transformer | 13 → 9 | 0.265 → 0.184 | 0.878 → 0.878 | 未監査で公開のまま |
| flash-attention | 11 → 4 | 0.204 → 0.074 | 0.944 → 0.944 | 未監査で公開 → 非公開 |

  - 残る強い関係は 19 本すべて手作業で正しい: GNN は VGAE ← GCN・MoNet ← GCN・DiffPool ← GraphSAGE、MoE は Expert Choice ← Shazeer・V-MoE ← GShard・GShard → Expert Choice（contrasts）、ViT は TransUNet・Video Swin・Swin-Unet・Swin V2（supersedes）と基礎文献リストの 5 本、FA は版の 3 本と Blackwell ← FlashAttention-2
  - 手作業ラベルでの適合率（判断保留 1 本を除く）: 公開中 29/48 = 0.60 → 19/19 = 1.00。正しい強い関係 31 本のうち残るのは 19 本（引用文で裏付けられる 14 本はすべて残る。消えた 12 本は引用文の手がかりがない、引用文がない、または S2 にない組: Eigen → Shazeer、MMoE 系 4 本、GShard → Switch、Shazeer → V-MoE、Swin ← ViT、ViViT ← ViT、MoCo v3 ← ViT、SwinIR ← Swin、FlashDecoding++ ← FlashAttention）
  - **分類率（D3）は下がらない**: `classificationGate.ts` は方式で数え、`citation_heuristic`・`year_cite` だけを未分類とする。規則の `baseline_only`（`s2_context_rule`）も、補正した要旨の LLM（方式 `llm` のまま）も分類済み。GNN が上がるのは、落としたレコードの 14 本のうち 10 本が推定の辺だったため
- **残る課題**
  - MoE と FA は作り直すと `lineage_relation_share` で非公開になる（基準は変えていない）。D5 の原則どおりの結果で、裏付けのない強い関係を基準を通すために残すことはしなかった。公開に戻すには、引用文の取りこぼし（MoE で S2 に引用文がない組、「inspired by [54] … [26]」のように 2 本を引く文）を減らすか、基準そのものを利用者が見直す
  - 生成の規則が変わったので、作り直してから `theme_min_generated_at` を進める（skill の手順どおり。この作業では進めていない）
  - S2 の被引用数を同一性の検査に渡していない（S2 の参考文献の取得は被引用側の `citationCount` も返すが、キャッシュに残していない）。テーマ外のノード（FA の DeepSeek-V3.2、ViT のレーダーの論文、MoE の Conditional Channel Gated Networks）はこの検査の対象外で、話題の判定（D7）の課題

## 実装メモ（R2-23、引用文で裏付けられる強い関係の取りこぼし）

R2-22 の後、手作業ラベルで正しい強い関係 31 本のうち残るのは 19 本だった（適合率 19/19）。**適合率を保ったまま、引用文（または引用元の論文自身の文）で裏付けられる強い関係を拾い直した。** D5 の原則（被引用論文を名指しし、手がかりの語を含む文が必要）と公開の基準（`theme_min_lineage_share` 0.10）は変えていない。LLM の新しい呼び出しはしていない。S2 と OpenAlex への問い合わせは調査用に少量（参考文献の再取得 103 件、被引用側の /citations 2 件、OpenAlex の要旨 2 件、S2 の著者 8 件のバッチ）で、結果は作業用のディレクトリに置き、`data/state` は書き換えていない。

- **調べたこと（作業の指示 a〜e）**
  - (a) S2 は 1 組に引用文を何本も返す（再取得した 304 組のうち 78 組が 5 本以上、最大 21 本）。キャッシュが **4 本で切っていた**ため、裏付けの文が落ちていた（ViViT ← ViT「We propose … inspired by … [18]」、MoCo v3 ← ViT「our modified ViT」、Swin ← ViT の対比の文はどれも 5 本目以降）。被引用側の `/citations` は同じ引用の記録を返すだけで、文は増えない
  - (b) 複数の文献を引く文: 被引用論文の番号が推定できないと「inspired by [54] who … [26]」を名指しと判定できなかった。文脈どうしで共通の番号がちょうど 1 つならそれを被引用論文の番号とする（V-MoE ← Shazeer で 54）。逆に、手がかりの語が別の文献にかかる文（「prior works [8, 15] …, we study the frameworks that are based on Siamese networks, including MoCo [19]」の [15]、「… pooling layers based on the Graclus method [16]」の ChebNet）を除くため、**手がかりの語から節の終わり（「.」「;」）までに被引用論文の名前か番号があること**を条件にした（番号だけで示し複数の文献を引く文では、手がかりの直後の番号の組に含まれること）。「GCN [26] … as particular instances of our approach」は被引用論文が手がかりの前に来る型なので例外
  - (c) 手がかりの語: 既存の規則が「builds upon」「based on」「adopt」「extend」「variant of」をすでに持っていた。足したのは「our modified ViT」（自分の改変版として名指し）、対比の主語としての引用元の自称（題名の「:」の前。「These merits make Swin Transformer suitable …, in contrast to previous Transformer based architectures [19]」）、文頭の「While / Whereas X …, we / our …」の対比。自称は継承の主語には使わない（「… a special case for GShard」「the Swin Transformer is manually adapted from a standard Transformer」のように目的語であることが多い）
  - (d) 要旨: 引用文に強い手がかりがないとき、**引用元の論文自身の要旨の 1 文**が被引用論文を語で名指しし、手がかりの語の句（次の「,」まで）にその名前があれば根拠にする（規則名 `abstract_build` / `abstract_contrast`、方式は `s2_context_rule` のまま、理由欄は「（引用元の論文の要旨から規則で判定）。要旨: "…"」）。要旨は生成側がすでに持っている OpenAlex の要旨（転置索引から復元）で、新しい取得はしない。S2 の要旨は出版社が伏せることがあるので使わない。表示は引用文と同じく 1 文・約 300 字で、サイトは出典を「新しい論文の要旨」と表示する（`apps/web/lib/lineage/evidence.ts`、how-it-works にも一文を足した）。引用文の LLM は要旨を見ないので、要旨の根拠の辺には聞かない（省略の理由 `abstract_evidence`）
  - (e) 版の違い: S2 は arXiv 版と会議版を 1 件にまとめていた（Switch・PVT・Segmenter・ShiftViT はどれも 1 件で、引用文 0 本）。版をまたいで集めても増えない。MMoE（KDD 2018）と AdaMV-MoE（ICCV 2023）など**出版社が参考文献を伏せている論文**（`data: null`、再取得した 103 件中 6 件）は引用元側から取れない。被引用側の `/citations` には引用文があった（MMoE ← Eigen は Eigen の被引用 501 件の中にある）が、文は「… is inspired by the MoE model [21] and the recent MoE layer [16, 31]」で主語が切れ、番号の組を Shazeer と共有するので裏付けにならない。被引用数の多い論文（ViT など数万件）では 10 ページでも探し切れないので、実装はしていない
- **実装**（`classify/apiRelations.ts`・`classify/citedTarget.ts`・`theme/s2Citations.ts`・`theme/s2Relations.ts`）
  - S2 のキャッシュは 1 組あたり最大 12 本・各 400 字（以前は 4 本）。4 本以上を新しい上限で保存した組には `x: 1` を付け、印のない 4 本の組は次の生成で引用元の論文を 1 回だけ取り直す（取り直せなければ保存済みの 4 本を使う）。今のキャッシュでは 57 件の引用元が対象。`s2 citations summary` に `context refreshes=` を足した
  - **引用文を増やすと既存の規則の誤りも増える**ので、同時に否定の手がかりを足した: 実験のための構造の写し（「We use the same architecture as Kipf & Welling (2017)」）、データセットごとの設定の行（「PPI and Reddit: We use …」）、学習の手順（「We adopt learning rate warmup [16] for 40 epochs」）、分析・計測の手順の踏襲（「we follow Brown et al. (2020) and include all adjectives … our analysis」「we measure the runtime … following [20]」）、「Based on DeiT and Swin, we systematically analyze …」、「We use … similar to MobileNetV3 and LeViT」。ほかに、他の文献と共有する番号の組での対比は対象を特定しない（「Unlike CNN backbone networks [53, 21] …」）、「us-ing」（PDF の改行のハイフン）の us を一人称にしない、「we propose a strong baseline model SwinIR」の baseline を比較とみなさない
  - LLM の答えが規則と別の強い関係のとき（Shazeer ← Eigen: 規則は contrasts、キャッシュの LLM は extends）の理由欄の注記を「規則の手がかり … がない」から「食い違う」に直した（関係は R2-22 どおり baseline_only）
- **評価用の手作業ラベル**（`test/fixtures/lineage-eval/relation-precision-r223.json`、`relationPrecisionR223.test.ts`）: R2-22 の 58 本を 12 本の引用文と要旨の全文で更新し、新しく見えた文で裏付けられる 6 本を判定し直した（V-MoE ← Shazeer、Swin ← ViT、MoCo v3 ← ViT、ViViT ← ViT、SwinIR ← Swin、Shazeer ← Eigen）。公開中の辺 1 本（Switch → Expert Choice の contrasts、正）を足した。さらに、再取得した参考文献の中で R2-23 の規則が強い関係を変える組から 19 本を手作業で判定して `rule_cases` に入れた（規則の変化から選んだので難しい例に偏る）。R2-22 の 4 本の信号での回帰は `relationPrecisionR222.test.ts`（19 → 21 本、適合率 1.00）

| ラベル | R2-22 の規則 | R2-23 の規則 |
|---|---|---|
| R2-22 の 58 本（4 本の引用文） | 19/19（適合率 1.00）、再現率 19/31 | 21/21（1.00）、21/31（V-MoE ← Shazeer、SwinIR ← Swin） |
| 更新した 59 本（12 本の引用文＋要旨） | 23/23（1.00）、23/32 | **25/25（1.00）、25/32**（引用文で裏付けられる正しい関係 20/21） |
| rule_cases 19 本 | 5/14（0.36） | 7/8（0.88） |
| 合計 78 本 | 28/37（0.76） | **32/33（0.97）**、32/39 |

  - R2-22 の規則のまま引用文を 12 本にすると、rule_cases で誤りが 9 本出る（上の否定の手がかりが要る理由）。R2-23 の誤り 1 本は MAE の「Following [15], we adopt an extra BatchNorm layer」で、実装の細部の踏襲を V-MoE の「Following [39], we place the MoEs on every other layer」（設計の採用、正）と規則で見分けられない（本番では引用文の LLM が確認する対象）
  - 残る取りこぼし 7 本: FlashDecoding++ ← FlashAttention（手がかりの文なし）、MMoE 系 3 本と AdaMV-MoE ← Expert Choice（参考文献が伏せられている、または背景だけ）、Switch ← GShard（引用文 0 本）、Shazeer ← Eigen（規則と LLM の食い違い）
- **広い範囲の確認**（公開中の辺以外も含む、規則だけ）: 再取得した 97 件の参考文献 5,122 組（引用文のある組）で、R2-22 の規則＋4 本と R2-23 の規則＋12 本＋要旨を比べると 36 組が変わる。新しい強い関係 17 本のうち手作業で正しいのは 15 本（誤りは上の MAE と、「But different from RPE …」を Swin の対比とした 1 本）。強い関係から外れた 19 本はどれも誤りだった（データセット・比較実験の相手・「skip connections を適用できる」・複数の文献の対比など）
- **試算**（公開中の各辺を通し直し、品質表と同じ `themeGateChecks`。R2-22 と同じく落とすレコードを除く。A は今のキャッシュの 4 本の引用文、B は 12 本に取り直した引用文と OpenAlex の要旨。新しい LLM 呼び出しなし、キャッシュにない引用文 LLM の答えは規則のまま）

| テーマ | 強い関係 R2-22 後 → A → B | lineage_relation_share R2-22 後 → A → B | 今の基準での公開（B） |
|---|---|---|---|
| graph-neural-network | 3 → 3 → 3 | 0.023 → 0.023 → 0.023 | 非公開のまま |
| mixture-of-experts | 3 → 4 → 5 | 0.050 → 0.067 → 0.083 | 非公開のまま |
| vision-transformer | 9 → 10 → 13 | 0.184 → 0.204 → 0.265 | 未監査で公開 |
| flash-attention | 4 → 4 → 4 | 0.074 → 0.074 → 0.074 | 非公開のまま |

  - 増えた 6 本はすべて手作業で正しい: V-MoE ← Shazeer（extends）、Expert Choice ← Switch（contrasts）、Swin ← ViT（contrasts）、MoCo v3 ← ViT・ViViT ← ViT（extends）、SwinIR ← Swin（要旨、extends）。分類率は変わらない（GNN 0.953、MoE 0.850、ViT 0.878、FA 0.944）
  - 本番では引用文が増えた組の引用文 LLM の問い合わせはキャッシュに当たらない（入力が変わる）。聞くのは規則が強い関係を出した組だけなので、4 テーマの試算で 9 件
- **残る課題**
  - MoE（0.083）・FA（0.074）・GNN（0.023）はまだ基準に届かない。MoE は参考文献が伏せられた論文（MMoE・AdaMV-MoE）と引用文のない組（Switch ← GShard）、FA は版の系列（FA-2/3）以外の辺に継承の文がないことが原因で、規則で拾える裏付けの文は残っていない。基準を下げるか、引用元の本文（arXiv の LaTeX、design 44 §3）から文を取るかは利用者の判断
  - 生成の規則と S2 キャッシュの形が変わったので、テーマを 1 本ずつ作り直してから `theme_min_generated_at` を進める（この作業では進めていない）
  - 文脈から読む手法名が部品の略称を拾うことがある（SwinIR の「Swin Transformer layer (STL) [56]」から「STL」を Swin の名前とみなし、「We show the effects of … STL number」を引用文に選ぶ）。強い関係には影響しないが、背景の辺の引用文の選び方の課題

## 実装メモ（R2-24、LLM なしの系譜生成）

利用者の方針「系譜は LLM なしで、API（Semantic Scholar の引用文・意図・isInfluential、OpenAlex の参考文献、題名の版、基礎文献リスト）で作る」を、テーマ・会議・深掘りの 3 つの生成で選べるようにし、**テーマの既定を LLM なしにした**。D5（強い関係は被引用論文を名指しする手がかりの文が要る）と公開の基準（分類率 0.8、`theme_min_lineage_share` 0.10）は変えていない。新しい LLM 呼び出しはしていない。S2・OpenAlex への新しい問い合わせもしていない（R2-23 で取った作業用キャッシュで試算）。

- **LLM を呼んでいた所**（2026-10-11 の develop）

| 生成 | 呼び出し | 決めていたこと | 前の「LLM なし」の扱い |
|---|---|---|---|
| テーマ | 引用文の prompt（`theme/s2Relations.ts`、`relation-prompt-v4-context`、gpt-oss-20b、6 組ずつ）。BFS・被引用側・遅延分・ノード間の辺のすべての組（`bfs.ts::classifyPair`、`applyDeferredS2Relations`） | 規則の extends / contrasts を確かめるか baseline_only に下げるだけ（`mergeContextAnswer`、R2-22 から作ることはできない） | 規則の結果がそのまま残る |
| テーマ | 要旨の prompt（`llm/base.ts` の `classifyRelation`、`classify.ts::deriveRelation`、`--llm-strict ambiguous` のとき）。S2 に組がない・引用文も意図もない組 | 関係の種類。ただし強い関係は `relationGuard` の規則 0・3 で baseline_only に直るので、実質は「辺を残すか（unrelated・低い確信度なら捨てる）」と、分類率で未分類に数えられないこと | 年と引用の推測 → `citation_heuristic`（未分類）。年が 6 年以上離れた組は辺なし |
| 会議（`conference/buildLineage.ts`、collect-weekly） | 要旨の prompt（`classifyCachedV2`） | 関係の種類 | 失敗時は `deriveRelation` の推測。鍵がなければ workflow が生成をやめて前回を残す |
| 深掘り（`deep/buildDeepLineage.ts`） | 要旨の prompt（`completeJson`） | 関係の種類 | 失敗した組は辺なし。鍵がなければ `buildProvider` が投げて生成できない |
| 会議（OpenAlex 版、`buildConferenceLineage.ts`） | なし | — | すべて `citation_heuristic` の successor 0.4（下の残る課題） |

- **切り替え**: `PAPERPILOT_LINEAGE_LLM=on|off`（`lineage/shared/lineageLlm.ts`、on/off 以外は誤りとして止める）。テーマの CLI は `--lineage-llm on|off` が優先で、無指定は **off**。off のときは `--llm-strict` を無視して（標準エラーに書く）プロバイダを作らない（LLM の鍵が要らない）。会議・深掘りは無指定なら on のまま（評価していないため）で、off のときはプロバイダを作らず S2 の引用文（`s2_references.json` のキャッシュを共有）で分類する。成果物の `meta.lineage_llm` に `off` を記録する
- **LLM なしの分類**（`theme/noLlmRelation.ts`、テーマの BFS と会議・深掘りで共通）: 題名の版 → S2 の引用文・意図の規則（`deriveS2Relation`、LLM なしなので規則の結果が確定）→ LLM を使わない規則（`deriveRelation`: unarXive の文型・S2 の意図・基礎文献リスト）→ 残りは新しい方式 **`api_citation`**
  - `api_citation` は「参考文献リストで引用を確認した。関係の種類を述べる引用文はない」という辺で、関係はいつも `baseline_only`（参照/背景）、確信度 0.5、理由欄は「〜は〜を引用している（OpenAlex / Semantic Scholar の参考文献リストで確認。関係の種類を述べる引用文はないため参照/背景として扱う）。」。前の推測（`year_cite` → `citation_heuristic`）と、年が離れていて推測もなかった組（LLM ありなら要旨の prompt に聞いていた組）がこれになる。S2 が影響の小さい引用（`isInfluential: false`）とした組は前と同じく捨てる
  - 出すのは S2 の問い合わせが答えた組だけ（`citationListSource`）: S2 の参考文献にある組（出どころ Semantic Scholar）、S2 が引用側の参考文献を持つがこの組がない・S2 に引用側がない組（出どころは BFS が取ったリスト、ふつうは OpenAlex）。**S2 にその回つながらなかった組（`fetch-failed`）と、S2 の関係分類を切っているとき（`PAPERPILOT_S2_RELATIONS=off`）は前のまま `citation_heuristic`**。引用文を読んでいないのに読んだように見せないため
  - 契約・JSON Schema（v1・v2）・web の閉じた集合・監査の内訳に `api_citation` を足した。web の表示名は「参考文献リスト（引用の事実のみ）」
- **分類率（D3）の数え方**: `api_citation` は「分類済み」に数える。主張は「引用している」だけで、それは参考文献リストという API の記録で裏付けられているので、主張と根拠が合っている。未分類（`citation_heuristic`・`year_cite`）として残るのは、LLM ありで LLM が答えなかった組と、LLM なしで S2 に届かなかった組で、どちらも本当に「読むべき根拠を読めなかった」組。S2 が落ちた回は分類率が下がって生成が止まり（終了コード 5）、前の版が残る。生成時のログに `citation-only (api_citation)=N` と `lineage-llm: off — api_citation=…, s2_unreachable=…` を出す（`ClassifiedRate.referenceOnly`）。系譜として意味のある関係が少ないグラフは、これまでどおり `lineage_relation_share` が止める
- **引用文の LLM の下げを規則で置き換え**: R2-22 で LLM の下げが正しかった 2 本のうち、VR-GCN ← GraphSAGE は R2-23 の規則（「subsample … following Hamilton et al.」などの設定の踏襲）で既に baseline_only。Hash Layers ← BASE Layers は「we adopt the BASE Layer setup [10] and code base」が `we … adopt` の継承の手がかりに当たっていたので、**他の研究の実験設定・コードベースを使う文**（`adopt/use/reuse/borrow … setup / code base / experimental setting`）を否定の手がかり（`phrase_protocol`）に足した。再取得した参考文献 5,122 組で規則だけを比べると、変わるのはこの 1 組だけ
- **手作業ラベルでの比較**（`relationPrecisionR224.test.ts`。強い関係の適合率・再現率。「LLM あり」はキャッシュの引用文 LLM の答えを使う本番の経路）

| ラベル | LLM あり | LLM なし（R2-24 の規則） | LLM なし（規則の追加前） |
|---|---|---|---|
| R2-22 の 58 本 | 21/21（1.00）、再現率 21/31 | 22/22（1.00）、22/31 | 22/23（0.96、Hash Layers が誤り） |
| R2-23 の 59 本 | 25/25（1.00）、25/32 | 26/26（1.00）、26/32 | 26/27（0.96） |
| R2-23 の rule_cases 19 本 | 7/8（MAE の 1 本が誤り）、7/7 | 同じ | 同じ |

  - 違いは Shazeer ← Eigen の 1 本だけ: 規則は「While Eigen et al. (2013) uses two stacked MoEs …, our convolutional application of the MoE allows …」を名指しの対比として contrasts にする。LLM ありではキャッシュの答え（extends）と食い違うので baseline_only だった。手作業ラベルは強い関係（種類は extends）なので強い関係としては正しいが、**種類は一致しない**（種類まで合う数は LLM あり・なしとも 24）。監査では種類の違いとして見つかる
- **4 テーマの試算**（公開中の各辺を通し直し、品質表と同じ `themeGateChecks`。R2-23 で 12 本に取り直した S2 キャッシュと要旨、落とすレコードを除く。「LLM あり」は今の develop の規則＋キャッシュの答え、R2-24 の規則でも同じ数）

| テーマ | 強い関係 LLM あり → なし | lineage_relation_share | 分類率 | 今の基準での公開（LLM なし） |
|---|---|---|---|---|
| graph-neural-network（129 辺） | 3 → 4 | 0.023 → 0.031 | 0.953 → 1.00 | 非公開のまま（関係の割合） |
| mixture-of-experts（60 辺） | 5 → 6 | 0.083 → 0.100 | 0.850 → 1.00 | 未監査で公開（ちょうど基準） |
| vision-transformer（49 辺） | 13 → 13 | 0.265 → 0.265 | 0.878 → 1.00 | 未監査で公開（変わらず） |
| flash-attention（54 辺） | 4 → 4 | 0.074 → 0.074 | 0.944 → 1.00 | 非公開のまま（関係の割合） |

  - 強い関係の違いは 2 本: GNN の MoNet ← DCNN（規則の extends「… GCN [26] and DCNN [2] on graphs as particular instances of our approach」。キャッシュの LLM が「利用している」として下げていたが、手作業ラベルは extends で正しい）と、MoE の Shazeer ← Eigen（上の contrasts。種類は手作業ラベルと違う）。MoE が基準ちょうどに届くのはこの 1 本による
  - 方式の内訳（LLM なし）: GNN は `s2_context_rule` 117・`api_citation` 26（S2 にある組 8、S2 の参考文献に無い組 18）、MoE は 39・21、ViT は 36・7（ほかに基礎文献 5・題名の版 1）、FA は 48・3（題名の版 3）。LLM ありで要旨の LLM の答えだった辺と `citation_heuristic`（GNN 16・MoE 9・ViT 6・FA 3）はすべて `api_citation` に、引用文 LLM の答えだった辺は規則の結果になった（LLM ありの `llm` は GNN 11・MoE 16・ViT 1）
  - 試算は公開中の辺の集合のまま。本番の LLM なしの生成では、LLM ありなら要旨の LLM が捨てていた組（unrelated と答えた組）も `api_citation` として残るので、辺は少し増えうる（試算できない）。試算では S2 に届かない組がないので分類率は 1.00 だが、本番で S2 が 429 で落ちた組は `citation_heuristic` のままになる
- **workflow**: regen-themes.yml と theme-on-demand.yml の生成の段に `PAPERPILOT_LINEAGE_LLM: ${{ vars.PAPERPILOT_LINEAGE_LLM || 'off' }}` を置いた。LLM の鍵（Groq・Gemini）は env に残るが、off では読まれないので登録がなくても動く。リポジトリ変数を `on` にすれば前の LLM の経路に戻る。`--result-json` に `lineage_llm` を足し、`regenPending.ts` は `lineage_llm: off` の回を上限切れとして記録しない（off では LLM の上限に当たらないので、regen-retry.yml は何も再実行しない）。collect-weekly.yml の会議の系譜は `vars.PAPERPILOT_CONFERENCE_LINEAGE_LLM || 'on'`（既定は今まで通り）で、off のときは「LLM の鍵がなければ生成しない」見張りを飛ばし、S2 の鍵を渡す
- **テスト**: `noLlmRelation.test.ts`（`api_citation` の形・契約・分類率、出してよい条件、BFS での振る舞い）、`noLlmBuilders.test.ts`（会議・深掘りでプロバイダを作らない、引用文の規則と `api_citation`）、`relationPrecisionR224.test.ts`（上の表、Hash Layers の規則）、`classificationGate.test.ts`（CLI の既定・環境変数・誤記、regen-pending）、`build.test.ts`（off でプロバイダを作らない、S2 なしなら分類率で止まる）、workflow の env
- **残る課題**
  - 生成の規則が変わったので、テーマを 1 本ずつ LLM なしで作り直して確かめ、そのあと `theme_min_generated_at` を進める（この作業では作り直しも時刻の変更もしていない）
  - MoE が基準に届くのは種類の食い違う Shazeer ← Eigen の contrasts による。監査で種類が違うと判定されれば監査は通らない（作り直しが要る）
  - 会議・深掘りの既定は LLM ありのまま。LLM なしにするには会議の系譜を 1 つ作り直して比べる（S2 の参考文献を引用側ごとに 1 回引くので、鍵なしでは時間がかかる）
  - OpenAlex 版の会議の系譜（`buildConferenceLineage.ts`）は根拠なしに successor 0.4 を出している。`api_citation`（baseline_only）に変えるのが筋だが、公開中の会議の成果物が変わるので別の作業にする

### R2-25 公開の構造検査を「割合」から「本数」へ（2026-10-11）

- `lineage_relation_share`（発展系の関係が全体の 10% 以上、R2-17）をやめ、`lineage_relation_count`（発展・後継・置き換え・対立・ablation が 3 本以上、方針の `theme_min_lineage_edges`）に替えた。方針に `theme_min_lineage_share` を書いた場合だけ、割合の検査も行う
- 理由: R2-22 以降、強い関係は名指しと手がかりの語を含む引用文（または題名の版・基礎論文の一覧）がある場合だけ付く。正直に作ると大半は「参照（背景）」になり、割合は引用の多さで決まって質を表さなくなった（R2-23 の手元の作り直しで MoE 8.3%・FA 7.4%・GNN 2.3%、強い関係の正しさは 97%）。「総説の周りの背景だけの星形」を落とすという元の目的は、本数の下限で満たせる
- 同時に `theme_min_generated_at` を 2026-10-11T02:14:52Z に進めた。R2-22〜R2-24 の前に作った版（誤った「発展」を含む）は、作り直すまで公開しない
- ユーザーの判断: 2026-10-11（「根拠付きの強い関係が 3 本以上」案を承認）

## 実装メモ（R2-28、arXiv HTML の引用文・Crossref の参考文献・DBLP の会場）

[47](47-apis-and-oss.md) の推奨 1〜3 を、LLM なしの系譜生成に**選んで使える追加の根拠**として入れた。D5（強い関係は被引用論文を名指しし、手がかりの語を含む引用文が要る）と公開の基準は変えていない。LLM は使っていない。3 つとも**既定は off**（CI ではリポジトリ変数で `on` にする）で、1 実行あたりの上限がある。

- **arXiv HTML の引用文**（`theme/arxivHtml.ts`・`theme/arxivHtmlSource.ts`、`s2Relations.ts::deriveS2Relation`）
  - 対象は「S2 の組に使える引用文がない」組だけ: S2 が組を持つが文が 0 本（または使える文がない）、S2 の参考文献にない、S2 に引用元がない。S2 に届かなかった組（`fetch-failed`）と S2 に記録がない組（`no-id`）も R2-68 から対象（強い手がかりの引用文があるときだけ辺にし、なければ未分類のまま。R2-24 の止める仕組みは残る）
  - 引用元の arXiv ID: ノード自身の ID → S2 の問い合わせ ID（`ARXIV:…`）→ S2 の `externalIds`（引用元 1 本につき 1 回、`s2_references.json` の項目に `ax` として保存）
  - `https://arxiv.org/html/<id>`（LaTeXML）を取得し、`<li id="bib.bibN">` の参考文献と被引用論文を arXiv ID → DOI → 題名（正規化した題名が項目に含まれる。3 語未満は第 1 著者の姓も要る）→ 題名の語の 85% 以上＋第 1 著者の姓（一意のときだけ）で対応付ける。本文の `<p class="ltx_p">` を文に分け（`et al.`・`Fig.`・頭文字では切らない）、`href="#bib.bibN"` を含む文を引用文とする。図・表・キャプション・脚注・見出し・参考文献は除く。上限は S2 と同じ 12 本 × 400 字
  - **使い方は「強い関係を足すだけ」**: その文を R2-23 の規則にそのまま通し、手がかりの規則（`cue`）で、被引用論文を特定でき引用できる文による extends / contrasts になったときだけ、その辺を使う。それ以外は S2 だけの結果のまま（背景の辺は変わらず、辺の増減もない）。方式は `s2_context_rule` のままで、根拠は `evidence.source: arxiv_html`、理由欄は「（arXiv HTML（arXiv:2101.03961v3）の本文の引用文から規則で判定）。引用文: "…"」。web は出典を「arXiv HTML」、判定方法を「arXiv HTML の引用文」と表示し、本文へのリンクを付ける（`apps/web/lib/lineage/evidence.ts`・`EdgeEvidence.tsx`、how-it-works の説明と出典欄にも一文足した）
  - 作法: robots.txt（`Allow: /html`、`Crawl-delay: 15`）に従い、1 本ずつ、要求の開始の間隔は 15 秒以上。`/e-print`・`/src` は使わない。1 実行の取得は `PAPERPILOT_ARXIV_HTML_MAX_FETCHES`（既定 40 本 = 10 分）まで。**例外（D6、#702、設計 54 §3.10.7、オーナー承認 2026-12-09）: 本当に新しい分野（その slug の公開 lineage が無い）の初回 quick generate だけ min(10, 変数) 本（arXiv lane ≤ 150 s。変数を 10 未満に下げると新規の枠も下がる）。公開済み・監査済みの再依頼（`--match-published`）・regen・expand run は 40 のまま。** 枠で需要が打ち切られた（`budgetSkips > 0`）ら、公開後に**同一スコープ・枠 40 の裏再実行**を 1 回 dispatch する（D6a=b、`expand=false` の quick 再実行。公開直後の lineage が存在するので capped=false → 枠 40、`--match-published` で同じ深さ。depth-2 expand ではない。`request_id=arxiv-rebuild-<run id>` マーカーが run 名に出て識別でき、Worker watchdog はマーカー run を「最新の実行」選択で skip する。ループしない）。429・403・5xx が来たらその実行では arXiv への要求をやめる（再試行の繰り返しはしない）。User-Agent に連絡先（`PAPERPILOT_CONTACT_EMAIL`、なければ `PAPERPILOT_OPENALEX_EMAIL`）
  - キャッシュ `data/state/lineage-cache/arxiv_html_contexts.json`（新規、regen-themes が promote）: 引用元の arXiv ID ごとに版（`v3`）、取得日、HTML の有無、**聞かれた組の bib 番号と引用文だけ**を持つ。HTML 自体は保存も再配布もしない。有効期限 180 日（HTML なしは 30 日）。版が変わると組を捨てる
- **規則の追加 2 つ**（`classify/apiRelations.ts`。S2 の引用文にも効く）
  - 被引用論文が主語で、文末の関係節で引用元が採り入れている文（「Lepikhin et al. (2020) adapts … which we also follow.」）を継承の手がかりにした。その 1 本だけを引き、語で名指ししている文に限る
  - 比較の語の間に 4 語まで許した（「comparing the proposed ARMA layer with GNNs layers based on polynomial filters, namely … CayleyNets」の「based on」を継承と読んでいた）
  - S2 の引用文（R2-23 で取り直した 97 本の参考文献 5,122 組）で規則だけを比べると、変わるのは 1 組だけ: DeiT ← timm の「for a direct comparison and … we use for each model the definition in the same GitHub [52] repository」が extends → baseline_only（正しい修正）
- **Crossref の参考文献**（`theme/crossrefReferences.ts`、`bfs.ts` のノード間の辺）
  - OpenAlex にも S2 にも参考文献がない引用元（S2 が論文を知らない、または参考文献 0 件。古いキャッシュは「聞いた組が 3 つ以上ですべてなし」で判定。`s2_references.json` に件数 `n` を保存）で DOI があるものだけ、Crossref の `reference[]` で同じグラフのノードを探す（DOI・arXiv ID・題名）。見つかった組は `api_citation`（参照/背景、「Crossref の参考文献リストで確認」）。引用文はないので強い関係にはならない
  - 作法: `mailto` 付き（polite pool）なら同時 3・10 件/秒、なしなら同時 1・5 件/秒。429・403 でその実行は止める。1 実行 `PAPERPILOT_CROSSREF_MAX_REQUESTS`（既定 50）件まで。キャッシュ `crossref_references.json`（DOI ごとに参考文献を 1 件 200 字以内に縮めて保存、180 日）
- **DBLP の会場**（`theme/dblpVenues.ts`、`build.ts`）
  - 会場が arXiv・CoRR・空などのノードを、DBLP SPARQL（`sparql.dblp.org`、CC0）で引く。DOI（ノードの DOI と arXiv の DataCite DOI。DBLP は出版社の大文字小文字のまま持つので両方）で DBLP の題名を取り、題名の完全一致で全レコードを取る。CoRR 以外で、正規化した題名が同じ、年がノードの −1〜+3 年、著者の姓が 1 人以上一致するレコードだけを採り、最も早いもの（同年なら会議）にする。`venue_tier` も計算し直す（DBLP の略称 `NIPS`・`J. Mach. Learn. Res.` を表に足した）
  - 10 ノードずつ 2 問い合わせ、1 秒以上の間隔、1 実行 `PAPERPILOT_DBLP_MAX_QUERIES`（既定 20）まで。キャッシュ `dblp_venues.json`（ノードごと、90 日）。検索 API（Anubis の画面が出る）は使わない
- **workflow**: regen-themes.yml・theme-on-demand.yml の生成の段に `PAPERPILOT_ARXIV_HTML`・`PAPERPILOT_CROSSREF_REFERENCES`・`PAPERPILOT_DBLP_VENUES`（いずれも `vars.… || 'off'`）、`PAPERPILOT_ARXIV_HTML_MAX_FETCHES`（既定 40）、`PAPERPILOT_OPENALEX_EMAIL`（既存の秘密 `OPENALEX_EMAIL`）を足した。regen-themes は 3 つのキャッシュを package・promote する（空のファイルを置いた）
- **評価**（作業用ディレクトリ、`data/published` は書き換えていない。arXiv の HTML はローカルに 35 本あり、足りない分を 15 秒間隔で取得: 合計 15 本、すべて 200 か 404。S2 は `externalIds` のための少数の問い合わせのみ）

| ラベル（強い関係の適合率・再現率、LLM なし） | R2-24 | R2-28 |
|---|---|---|
| R2-22 の 58 本 | 22/22（1.00）、再現率 22/31 | 23/23（1.00）、23/31 |
| R2-23 の 59 本 | 26/26（1.00）、26/32 | **27/27（1.00）、27/32** |
| R2-23 の rule_cases 19 本 | 7/8（MAE の 1 本） | 同じ |
| LLM あり（キャッシュの答え）の R2-23 の 59 本 | 25/25、25/32 | 26/26、26/32 |

  - 増えた 1 本は **Switch ← GShard**（「… which we also follow」）。ラベルは successor（extends でも可）で、強い関係として正しい。ViT の基礎文献リストの辺 3 本（PVT・Segmenter・RevViT ← ViT）は関係は同じ extends のまま、引用文の裏付けが付いた（「we build upon the vision transformer ViT [19]」など）
  - 新しいテスト `relationPrecisionR228.test.ts`（引用文を記録した 10 組、`relation-precision-r228.json`）と `r228EvidenceSources.test.ts`（解析・作法・キャッシュ・Crossref・DBLP の記録済みの応答・既定 off）

| テーマ（公開中の辺を本番の LLM なしの経路で通し直し） | 強い関係 前 → 後 | arXiv HTML の対象の組 / 文献の対応 / 文あり / 強い関係 | 自動検査 |
|---|---|---|---|
| graph-neural-network（131 辺） | 4 → 4 | 合計 48 / 39 / 36 / 4（4 テーマ、取得 30 本・HTML なし 3） | 合格のまま |
| mixture-of-experts（67 辺） | 6 → **7**（Switch ← GShard） | 〃 | 合格のまま |
| vision-transformer（49 辺） | 13 → 13（基礎文献リストの 3 本が引用文の根拠に） | 〃 | 合格のまま |
| flash-attention（57 辺） | 4 → 4 | 〃 | 合格のまま |

  - 公開中の版との再現の食い違いは 0 本（HTML を使わない場合）。新しい強い関係はすべて手作業で正しい
  - 4 テーマで arXiv の取得は 30 本（15 秒間隔で約 8 分）。1 テーマなら上限 40 本で 120 分の枠に十分収まる
  - **DBLP**: 会場が arXiv などのノード 41 本のうち 24 本を直した（12 問い合わせ）。例: FlashAttention → NeurIPS、FlashAttention-2 → ICLR、Switch → J. Mach. Learn. Res.、PipeMoE → INFOCOM、ScheMoE → EuroSys、GraphSAGE → NIPS、DeepMoE → UAI。手で見て誤りはない。残る 17 本は DBLP に会議版がない（CoRR だけ）か題名が違う
  - **Crossref**: S2 の参考文献がない引用元は 4 テーマで 7 本。DOI があり Crossref が参考文献を返したのは PipeMoE（41 件）・AdaMV-MoE（93 件）・ScheMoE（55 件）で、同じグラフの論文がそれぞれ 6・11・5 本載っていた。ただし 3 本とも OpenAlex に参考文献がある（62・131・30 件）ので、今の条件（OpenAlex も S2 もないとき）では**4 テーマで辺は増えない**。OpenAlex の参考文献にあっても辺になっていない組（ScheMoE ← GShard など 10 組）は、ノード間の辺の条件（起点・新しさ）で外れたもので、Crossref の有無とは別の課題
- **残る課題**
  - 有効にするかは利用者の判断（リポジトリ変数 `PAPERPILOT_ARXIV_HTML` など）。有効にしたら 1 テーマずつ作り直して、`arxiv html summary` の行（取得数・BLOCKED の有無・HTML から作った強い関係の数）を確かめる
  - 取りこぼしの残り 5 本（LLM なし）: FlashDecoding++ ← FlashAttention（手がかりの文がない）、MMoE ← Eigen・MMoE ← Shazeer（KDD 版のみで arXiv HTML がない）、AdaMV-MoE ← MMoE・AdaMV-MoE ← Expert Choice（引用元の arXiv ID が解決できず HTML を引けない。47 では CVF の PDF の文も背景だけ）。LLM ありではこれに Shazeer ← Eigen（規則と LLM の食い違い）が加わる。MMoE 系は OpenAlex の GROBID XML（鍵と費用が要る、47 §2.2）でしか取れない
  - 「As in Shazeer et al. (2018); Lepikhin et al. (2020), Switch Transformers simplifies …」のような「As in X, 我々の手法は」の型は手がかりにしていない（複数の文献を引くため）
  - DBLP の会場は会議・論文誌の略称（`INFOCOM`・`EuroSys`）で表示される。`venue_tier` の表にない会場は preprint 扱いのまま

## 実装メモ（R2-31、範囲の対比より継承・引用の年の逆転・会議論文の年）

R2-29 の監査の下書き（第二審査）が挙げた生成側の誤り 2 つを直した。D5 と公開の基準は変えていない。LLM は使っていない。

- **「While X …, our <X の使い方> of …」は継承**（`classify/apiRelations.ts`）
  - 誤り: MoE の Shazeer ← Eigen が contrasts で公開されていた。引用文「While Eigen et al. (2013) uses two stacked MoEs …, our convolutional application of the MoE allows …」を R2-23 の対比の型（「While X …, our …」）で読んでいた。Shazeer らは本文で「Our work builds on this use of MoEs」と書いており、R2-23 のラベルも extends。ただしこの文は Eigen を名指ししない（前の文の「this use」を指す）ため S2 の引用文に入っておらず、規則からは見えない
  - 規則: 被引用論文を特定できる「While/Whereas X …, 」の文で、主節が「our ＋（2 語まで）＋ application / use / usage / version / variant / instantiation / extension / generalization / adaptation of」（引用元が X と同じものを自分の形で使う）なら、範囲の違いを述べる文として**継承（extends）**にする。次のときは対比のまま: 同じ文に明示の対比（unlike・in contrast to/with・differ(s/ent) from・as opposed to）か置き換え（instead of・rather than・replace）がある、または同じ組の別の文が被引用論文を明示的に対比している（`contrast` が立つ文）か比較を主張している（outperform・compared with・fair comparison などの `phrase_compare`）。理由欄の引用文はその「While …」の文のまま、確信度は対比と同じ 0.7
  - 「While in BERT the decoder can be trivial …, we found that …」（MAE ← BERT、ラベル contrasts）は主節が「we found」なので対比のまま
  - **手作業ラベル**: R2-22 の 58 本・R2-23 の 59 本・R2-23 の rule_cases 19 本・R2-28 の 10 組で、LLM なしの適合率 1.00 と強い関係の本数は不変（R2-22 22/31、R2-23 26/32、rule_cases 7/8）。Shazeer ← Eigen の種類がラベル（extends）と一致するようになった。LLM あり（キャッシュの答え）では、規則とキャッシュの答え（builds_on）が一致して強い関係として残るので R2-22 21 → **22**/31、R2-23 25 → **26**/32 に増え、R2-24 の「LLM あり・なしの食い違い 1 本」がなくなった
  - **広い範囲の確認**（R2-23 で取り直した 97 本の参考文献 5,122 組、規則だけ）: 変わるのは 1 組だけ（Shazeer ← Eigen、contrasts → extends。手作業で正しい）。5,122 組のうち「While/Whereas」の文で contrasts になるのは 2 組（この組と MAE ← BERT）
  - テスト: `scopeContrastR231.test.ts`（新規。明示の対比・比較・置き換えが勝つこと、MAE ← BERT が変わらないこと）、`cueRecallR223`・`relationPrecisionR222/R223/R224` の期待値を更新
- **引用の年の逆転と会議論文の年**（`theme/recordChronology.ts`、`build.ts`）
  - 引用の年の逆転: グラフ内でそのノードを引く論文の年が、ノードの最も早い年（年、または arXiv ID の年が早ければそれ）より 2 年以上前なら「逆転」とする。焦点でないノードは、引く論文の半分以上が逆転し、かつ逆転が 2 本以上か 3 年以上の差のときに**落とす**（辺も落ちる）。それ以外の逆転は印を付けるだけ。焦点のノードは印だけ。`meta.suspect_records` に `chronology_inversion:<逆転数>/<引く論文数>@<最大の差>` として R2-22 の記録と同じ形で入る（同じノードは 1 件にまとめる）。GNN の W4322614756（題名・DOI は 2025 年の GIScience の道路網の論文だが、OpenAlex では 2019〜2021 年の GNN 論文が引く混ざった記録。グラフ内では ARMA（2021）が引く）は `young_high_citations` の印に加えてこれで落ちる。ARMA（TPAMI 2021、arXiv 2019）のように雑誌版の年が遅いノードは arXiv の年で見るので逆転にならない
  - 会議論文の年: OpenAlex の年が独立した年と**ちょうど 1 年**ずれる会議論文は、その年に直す。出どころは (1) R2-28 の DBLP のキャッシュ（`conf/…` の記録で年があるとき。DBLP を on にした実行だけ）、(2) IEEE の会議論文の DOI が持つ開催年（`10.1109/<会議>.<年>.<番号>`、会場の名前が conference/proceedings/symposium/IJCNN など）。arXiv ID の年がノードの年以前のノード（arXiv が先の論文。GCN: arXiv 2016、ICLR 2017）は直さない。2 年以上のずれは別の版・別の記録なので直さない。直したノードに触れる辺の理由欄の「「題名」(旧年)」も新しい年に書き換え、`meta.year_corrections`（`{id, title, from, to, source}`）に残す。Gori ら「A new model for learning in graph domains」は 2006 → **2005**（DOI `10.1109/ijcnn.2005.1555942`）
  - DBLP の問い合わせは増やしていない（R2-28 と同じく会場が arXiv などのノードだけ）。会議論文の年を DBLP で確かめるには対象を広げる必要がある（残る課題）
  - テスト: `recordChronologyR231.test.ts`（公開中の GNN の該当ノード 29 本・辺 35 本を記録した `fixtures/record-chronology-r231.json` から作った写しで確かめる。公開中のファイルそのものは見ない）
- **4 テーマの試算**（公開中の各辺を本番の LLM なしの経路で通し直し、S2・arXiv HTML はキャッシュから。ネットワークなし。その後でノードの検査と品質表と同じ `themeGateChecks`。作り直す前の版は公開中と完全に一致＝再現の食い違い 0）

| テーマ | ノード 前 → 後 | 辺 前 → 後 | 強い関係 前 → 後 | 自動検査 |
|---|---|---|---|---|
| graph-neural-network | 35 → **34**（W4322614756 を落とす。Gori の年 2006 → 2005） | 131 → 130 | 4（extends 4）→ 4 | 合格のまま |
| mixture-of-experts | 22 → 22 | 67 → 67 | 7（extends 4・contrasts 3）→ 7（**extends 5・contrasts 2**） | 合格のまま |
| vision-transformer | 21 → 21 | 49 → 49 | 13 → 13 | 合格のまま |
| flash-attention | 15 → 15 | 47 → 47 | 4 → 4 | 合格のまま |

  - 公開中の 4 テーマに 2 つのノードの検査をかけて引っかかるのは、上の 2 本（W4322614756 を落とす、Gori の年）だけ
  - OpenAlex からの作り直し（R2-30 の手順、depth 1・seeds 5）は前の版では 4 テーマとも完了したが、後の版は OpenAlex の鍵なしの 1 日の予算が尽きて（`daily budget exhausted`、00:00 UTC に戻る）比べられなかった。CI では鍵があるので影響しない
- **残る課題**
  - MoE・GNN を作り直して監査の下書きを作り直す（GNN はテーマ外の M-NMF・ConvE が残る。標本のテーマ外の割合は別に確かめる）
  - 「Our work builds on this use of MoEs」のように被引用論文を名指ししない継承の文は、S2 の引用文にも arXiv HTML の引用文にも入らない（前後の文が要る）
  - 会議論文の年の確認を DBLP で広げるか（会場が arXiv 以外のノードも問い合わせる。1 実行の問い合わせの上限内）

### R2-26 要旨の出典・ライセンスと別論文の要旨（2026-10-11）

- 詳細は design 51 §9。系譜に関わる点だけ記す
- 題名と要旨の整合検査（R2-17）を `@paperpilot/core/abstract-sanity` に移し、「造語の題名に触れず別の固有名を導入する要旨」を別論文の要旨と判定する規則を足した。flash-attention の Longformer（OpenAlex W3015468748 の要旨が別論文「Murmurative Attention」）が該当。生成側（OpenAlex の要旨、`citingAbstractOf`）と表示側（公開済み成果物の読み込み時）で外す。r222/r223 の固定データは arXiv の要旨に差し替え、適合率テストは不変
- 根拠パネルの引用文は、途中から始まる・途中で終わる抜粋に「…」を付け、出典の行に引用元の著者名（et al.）を入れた

## 実装メモ（R2-35、依頼テーマの略称・テーマより前の別分野の論文・被引用の多い後継の取りこぼし）

依頼で作った「Low-Rank Adaptation」（69 ノード、未監査）の 2 つの誤りを直した。LLM は使っていない。監査済みの 4 テーマの成果物は変わらない（下の試算）。

- **原因 1: QLoRA が入らない**
  - OpenAlex の LoRA（W3168867926 = arXiv 2106.09685、Hu ら）は 1 つの記録で、題名は Zenodo の別記録と混ざって壊れている（R2-34 で S2 の題名に差し替え済み）。ICLR 版などの別 ID は無い（題名検索で確認）ので、別名として合わせる記録は無い。OpenAlex の被引用数は 2,510（S2 は 24,206）
  - QLoRA の OpenAlex の記録は arXiv 版（W4378509449）・NeurIPS 版（W7133233472）とも `referenced_works` が 0。DoRA・LoRA+ も 0。だから `cites:W3168867926` は QLoRA を決して返さない（返すのは参考文献を持つ雑誌・会議の記録だけ）
  - S2 の `/citations` は新しい順で、`offset + limit < 10000` の上限がある。LoRA の 1 ページ目は 2026 年の論文 1,000 本だけで、2023 年の QLoRA には届かない
  - さらにテーマの語は「low rank adaptation」と頭字語「LRA」だけで、「LoRA」は語ではなかった。QLoRA は種（DoRA・LoRA+）の参考文献としては候補に上がっていたが、題名・要旨に語が無く z = 0.57 < zHi で門に落ちていた。VeRA・AdaLoRA・rsLoRA・HydraLoRA も埋め込みだけで入っていた
  - 種の選び方（`meta.seeds`/`canonical_seeds`）: サーベイの参考文献から正準の手法論文を最大 5 本（`canonicalSlots = ceil(seeds/2)`）、残りを検索の候補から。初回（depth 1・seeds 5・width 8）は 13 ノードで疎（15 未満）だったため `--auto-expand` が depth 2・seeds 10・width 12 で作り直し、それが公開された（`meta.depth = 2`・種 10 本）
- **原因 2: 2013〜16 年の話者適応などが入る**
  - depth 2 で、埋め込みだけで入った「Low-rank plus diagonal adaptation」（2016、z 2.2）の参考文献が展開され、音声認識の話者適応の論文 6 本が埋め込み（z ≥ 1.0、語の一致なし）で入った。互いに引き合う塊になって `confirmWeakAdmissions` の対象外（z ≥ zHi）
  - Adafactor（2018）・「To Tune or Not to Tune?」（2019）も埋め込みだけ。GaLore・Flora・rsLoRA が背景として引くだけ
- **直したこと**
  - **種が定義する略称を語にする**（`topicScope.ts::deriveThemeAcronyms`・`TopicScope.withDerivedTerms`、`build.ts`）: 種の題名・要旨で「<テーマ名> (X)」「<テーマ名>, or X」の X が、テーマ名（と別名）の内容語の頭文字を順に表し、2 本以上の種が同じものを定義していれば、テーマの語に足す。埋め込みの問い合わせ文は変えない。4 文字以上で大文字小文字が混ざる略称は、前に文字が付いた名前（QLoRA・PRILoRA・OLoRA）にも一致する（右側は従来どおり語の境界。LoRaWAN・Lora は一致しない）。LoRA のテーマで「LoRA」が足される。GNN・MoE・ViT は既に語なので何も足されない。ログ `topic terms: derived acronym(s) from the seeds: …`
  - **埋め込みだけのノードは展開しない**（`bfs.ts`、`TopicScopeOptions.expandEmbeddingOnly`、既定 false）: 題名・要旨にテーマの語が無いノードの参考文献は別分野の近所なので、depth 2 以降で広げない（支持で入ったノードと同じ扱い）。CI の depth 1 では影響なし
  - **種より前の、埋め込みだけのノードには引用文の裏付けを求める**（`bfs.ts::confirmPreSeedEmbeddingAdmissions`、`preSeedYears`、既定 1）: 埋め込みだけで入り、最も早い種の年より 2 年以上前のノードは、語のある（または対象外の）ノードとの辺で、引用文の手がかりのある強い関係（extends/successor/supersedes/contrasts、`api_citation`・推測・基礎論文の一覧は除く）が無ければ、相互参照の後で落とす。背景としての引用は何本あっても数えない（doc 42 で共引用の支持を切ったのと同じ理由: 隣の分野の古典は多くのテーマ内の論文に背景として引かれる）。候補どうしの辺も数えない。ログ `topic gate: dropped pre-seed embedding-only node …`
  - **被引用の多い後継を探す**（`s2Expansion.ts::rankedCiters`・`s2Citations.ts::searchByCitations`、既定 off、`PAPERPILOT_S2_DESCENDANT_SEARCH=on`、候補数 `PAPERPILOT_S2_DESCENDANT_CANDIDATES` 既定 16）: 1 テーマに 1 回、S2 の bulk 検索（テーマ名・別名・略称の OR、被引用数の降順、最も早い種の年以降）の上位を OpenAlex の ID に寄せ、各候補の S2 参考文献（キャッシュあり、関係分類と共用）でその種を引いているものだけを、その種を引く論文の候補に足す。その後は今までどおり要旨・門・幅で絞る。検索や参考文献が取れないときは展開の失敗として記録（終了コード 4、公開中のファイルは残る）。ワークフローは `vars.PAPERPILOT_S2_DESCENDANT_SEARCH || 'off'`
  - 種を引く論文の並びは OpenAlex と S2 の被引用数の大きい方で（`bfs.ts::bestCitationCount`。OpenAlex は arXiv だけの論文を少なく数える。QLoRA 500 対 5,951）
- **試算**（基準 = develop 0e2326b。同じ日に記録した HTTP の答えを両方に再生（`test/system/support/fixtureFetch.ts` の記録と再生）。埋め込みあり・LLM なし・`--primary-source openalex`。4 テーマは depth 1・seeds 5・width 8、基準の再生は公開中の成果物とノード・辺の数まで一致）

| テーマ | 基準 | 変更後 | 増えた | 減った |
|---|---|---|---|---|
| flash-attention | 14 ノード / 46 辺 | 同じ（`generated_at` 以外バイト一致） | なし | なし |
| graph-neural-network | 34 / 141 | 同じ（バイト一致） | なし | なし（M-NMF・ConvE は語の一致で入っているので残る） |
| mixture-of-experts | 21 / 65 | 同じ（バイト一致） | なし | なし |
| vision-transformer | 20 / 48 | 同じ（バイト一致） | なし | なし |
| low-rank-adaptation 初回（1/5/8） | 13 / 18 | 13 / 25（まだ疎 → 作り直し） | QLoRA、C-LoRA | LMF（2013、音声の低ランク分解）、LRPD（2016） |
| low-rank-adaptation 作り直し（2/10/12、公開される方） | 85 / 338 | 79 / 345（検索 on: 82 / 361） | QLoRA（辺 29 本、LoRA → QLoRA を含む）、PEFT の 7 本（Scaling Down to Scale Up、MeZO、SLoRA、SPT ほか）、ラマン分光の応用 1 本。検索 on でさらに SPoT・LoSparse・SliceFine | 話者適応 8 本（2013〜16）、Adafactor、To Tune or Not to Tune?、アダプタ系 4 本（Bapna 2019、Unsupervised Domain Adaptation with Adapter、Hierarchical Domain Adaptation、LLaMA-Adapter。埋め込みだけのノードを広げなくなったため）、LoRA-SB（幅の競合） |

  - 監査済み 4 テーマで埋め込みだけで入ったノード（FA の Routing Transformer・Rabe & Staats など 4 本、GNN 2 本、MoE 3 本、ViT 2 本）は、どれも最も早い種の年の 1 年前以降なので新しい規則の対象外
  - 検索 on の LoRA: 上位 16 本のうち種を引くのは 13 組。OpenVLA・Stable Video Diffusion・AnimateDiff などの応用は門で落ちる（LoRa 無線の論文も検索には出るが同じく落ちる）。この回は QLoRA が略称だけで既に入っていたので、検索の上乗せは 3 本
- **公開中の LoRA を作り直した**（テーマの CLI そのもの、依頼と同じ引数 `--depth 1 --seeds 5 --width 8 --since-year 2018 --llm-strict ambiguous --primary-source openalex --auto-expand`、LLM なし、検索は既定の off。HTTP は同じ日の記録を再生し、無いものだけ取りに行った）: 69 ノード / 261 辺 → **74 / 327**。QLoRA が入り、話者適応 8 本・Adafactor・To Tune or Not to Tune? が消えた。初回 13 ノードで作り直しになるのは前と同じ。その後 `generateThemesManifestCli`・`computeThemeQualityCli`・`buildLineageQualityCli --as-of 2026-10-12T09:36:46Z`。区分は変わらない（監査済み 4・未監査 1）
- **残る課題**
  - 「Accelerating Ill-Conditioned Low-Rank Matrix Estimation via Scaled Gradient Descent」（2020）は Riemannian Preconditioned LoRA の引用文で extends（手がかりあり）なので残る。「Low-Rank Matrix Recovery With Scaled Subgradient Methods」（2021）は最も早い種と同じ年なので対象外。年の窓を 0 にすると FA の 2021 年のノード（監査でテーマ内）が落ちるので広げていない
  - LoRA → QLoRA は baseline_only（S2 の引用文に手がかりの文が無い）
  - 応用の題名（「…via Low-Rank Adaptation」で別の課題）は従来の規則のまま
  - 検索 on は利用者の判断（リポジトリ変数）。on にしたら 1 テーマずつ作り直し、`ranked descendant search: candidates=…, verified seed citers=…` の行を見る
- テスト: `topicGateR235.test.ts`（新規: 略称の導出・一致、種より前の埋め込みだけのノード、depth 2 で展開しないこと、検索の候補の確かめ・失敗の記録・キャッシュ）、システムテスト `themeDescendantSearch.system.test.ts`（実 CLI で検索 on: 引く候補だけが後継として入る、検索が 503 なら終了コード 4 で公開中のファイルはバイト一致。合成の記録 `fixtures/theme-descendant-search`）、`r228EvidenceSources`・`r2-6-regen-reliability` に既定 off の確認を追加

## 実装メモ（R2-37、作り直しで公開中のテーマを隠さない）

- **事故**（2026-10-12）: 依頼で作った Low-Rank Adaptation（未監査で公開、74 ノード / 327 辺）は、初回（depth 1・seeds 5・width 8）が 13 ノードで疎だったので `--auto-expand` が depth 2・seeds 10・width 12 で作り直したものだった。その後 `regen-themes.yml`（run 38243384558）が `--auto-expand` なしの depth 1 で作り直し、21 ノード / 39 辺・発展系の関係 2 本（`lineage_relation_count` 2 < 3）になった。生成は完全で分類率も基準を超えていたので、書き込み前の検査（完全性の exit 4、分類率の exit 5）はどれも止めず、リリースで公開中のテーマが blocked の版に置き換わって消えた。R2-35 の後は depth 1 でも 21 ノード（15 以上）になるので、ノード数だけを見る従来の `--auto-expand` でも作り直さなかった
- **直したこと**
  - **公開の検査を使い回す**（`theme/publishGuard.ts`）: 成果物の区分を、リリースが品質表を作るのと同じ `buildLineageQuality.collectionRow`（方針 `lineage-quality-policy-v1.json`）で出す。数値を二重に持たない。`collectionRow` は書き込む前のバイト列を `payload` で受け取れるようにした
  - **自動の作り直しの条件**（`cli.ts`）: `--auto-expand`（依頼）は、初回が疎（15 ノード / 5 辺 未満）なときに加えて、**初回が公開の検査で blocked になるとき**（発展系の関係・分類率・ノード数・辺の数・サーベイの割合など、方針の基準のどれか）にも 1 回だけ作り直す。作り直しが blocked で初回が公開できる版なら初回を残す（LIN-18）
  - **regen と依頼の引数を揃える**: `regen-themes.yml` は依頼と同じ `--depth 1 --seeds 5 --width 8 --since-year 2018 --llm-strict ambiguous --primary-source openalex` に `--match-published` を付ける。公開中の `meta.depth` が指定より深い（＝依頼で作り直された）テーマは最初から作り直しの引数（depth 2・seeds 10・width 12）で作る。depth 1 の結果が blocked なら 1 回だけ広げて作り直す。疎であることだけでは広げない（監査済みの FA は 14 ノードで、疎を理由に広げると別のグラフになる）。監査済みの 4 テーマは公開中の版が depth 1 で、検査を全部通っている（R2-35 の再生で depth 1 の作り直しが公開中とノード・辺の数まで一致）ので、`--match-published` で作り直しても広がらない
  - **公開中より悪い版で置き換えない**（`regressionRefusal`、書き込みの直前に `build.ts` の `publishGuard`）: 公開中（監査済み・未監査）のテーマを、(1) 品質表で blocked になる版、(2) 公開中の半分未満のノードの版（`--allow-shrink`、ワークフローの入力 `allow_shrink=true` で許す）で置き換えようとしたら、書き込まずに終了コード 6（`EXIT_REGRESSION_REFUSED`）。公開中のファイルはバイト一致のまま。`::error::` の行に公開中の区分・大きさと、新しい版で落ちた検査を出す。blocked のテーマ（サイトに出ていない）と新しいテーマは守る対象外
  - **監査済みのテーマの作り直し**: 監査は成果物の sha256 に結びついているので、作り直した版は品質表で `golden_fixture` が failed になり、**未監査ではなく blocked（非公開）になる**（`publicationTier`）。これも (1) として止め、利用者が再監査するつもりで作り直すときだけ `--allow-reaudit`（入力 `allow_reaudit=true`）で通す。この挙動（監査が古くなったら非公開）は今回変えていない。古い監査を「未監査」として公開し続けるかは利用者の判断
  - **ワークフロー**: `regen-themes.yml` は終了コード 6 を「refused」として数え、ジョブの要約にテーマと理由を書き、ほかのテーマを昇格した後で `verdict` を失敗にする。`theme-on-demand.yml` は従来どおり `--auto-expand`（6 なら昇格しない）
- **テスト**: `publishGuard.test.ts`（区分の判定が方針の値を読むこと、監査の結びつき、置き換えの可否の表）、`cli.publishGuard.test.ts`（事故の再現: depth 1 の blocked な作り直しが exit 6 でファイルがバイト一致、`--match-published` の引数、初回が blocked なときの作り直し、LIN-18、縮小と再監査の許可）、ワークフローの約束 `r2-37-regen-guard.test.ts`（依頼と regen の引数の一致、入力は env 経由、exit 6 の扱いと `verdict`）、システムテスト `regenGuard.system.test.ts`（実 CLI と記録した HTTP: 発展系の関係が基準に届かない作り直しは exit 6 で `data/published` がバイト一致、`--match-published` で広げた作り直しが取れなくても同じ、縮小と再監査）。ほかのシステムテストは監査済みの FA を作り直すので `--allow-reaudit` を付けた（`support/scenarios.ts`）
- 凍結した FA の成果物・監査・方針を `test/lineage/theme/fixtures/publish-guard/` に置いた（公開中のデータを直接読まない）

## 実装メモ（R2-32、会議の系譜を LLM なしで作り直す）

### 調査（2026-10-12 時点の品質表）

会議の系譜 13 件・deep 14 件はすべて blocked だった。`golden_fixture` が `unknown` なのは監査が無いだけで、未監査として公開するのを妨げない。止めていたのは次の自動検査。

| 対象 | 状態 | 落ちていた検査 | 原因 |
|---|---|---|---|
| aaai-2026, acl-2025, cvpr-2025, cvpr-2026, emnlp-2025, iccv-2025, icml-2025, neurips-2025 | 空の置き物（`{root:null,nodes:[],edges:[],meta:{source:"none"}}`） | `artifact_contract_v1`（`schema_version`・`clusters` なし）、`root_focus_resolve`（root も focus もなし）。そもそも `availability=unavailable` | 系譜を作っていない。web の probe を 404 にしないための置き物 |
| acl-2026, iclr-2025, icml-2026 | ファイルなし | `artifact_present` | 同上 |
| iclr-2026 | 旧 Python の LLM 版（`build_lineage.py`、158 ノード / 63 辺） | 契約 476 件（`schema_version`・辺の `relation`/`confidence`/`provenance` なし）、`catalog_seed_ids`（焦点に `seed_paper_id` なし 12 件）、`edge_semantics_complete` 63 件、`orphan_node_count` | 契約 v1 より前の形式。作り直すしかない |
| eccv-2024 | 旧 OpenAlex 版（`build_conference_lineage.py`、82 ノード / 73 辺はすべて `successor`） | 契約、`catalog_seed_ids`、`edge_semantics_complete`、`root_focus_resolve`（root null） | 同上。辺は引用を `successor` と読み替えただけ（根拠なし） |
| deep 14 件（iclr-2026） | 旧 LLM 版 | 契約、`deep_manifest_contract`（manifest が旧形式の裸の配列）、`deep_manifest_identity`、`catalog_seed_ids`、`edge_semantics_complete` | ICLR 2026 の目録は OpenReview のみで arXiv id が 0 件なので、arXiv で結ぶ deep の身元検査は作り直しても通らない |

既存の生成器:
- `conference/buildLineage.ts`（collect-weekly が使用）: Oral 論文だけを arXiv id → S2 で解決する。ICLR/ICML/NeurIPS 2025–26 の目録は OpenReview のみ（arXiv id 0 件）なので焦点が 0 件になり、空のグラフしか作れない。既定は LLM あり。テーマの公開検査（分類率・関係数など）も R2-37 の置き換え防止も無い
- `conference/buildConferenceLineage.ts`: OpenAlex のみ、辺は引用＝`successor` の推定（根拠なし）。どのワークフローからも呼ばれていない
- `deep/buildDeepLineage.ts` と `generateDeepManifest.ts`: 論文 1 本の深い系譜（LLM）。どのワークフローからも呼ばれていない
- `conference-on-demand.yml` は目録だけ、`regen-retry.yml` はテーマだけを扱う

目録の身元の網羅（系譜の種に使えるか）: ICLR 2026 と ICML 2025 はどちらも arXiv id 0 件・OpenReview id 100%。S2 の会場検索（`venue=ICML&year=2025`）は 2,689 件を被引用数順に返し、上位 1,000 件の 92%（917 件）が目録の題名と完全一致した。ICML 2025 は開催から 1 年以上たち被引用もあるので、こちらを 1 件目に選んだ。

### 決めたこと（会議の系譜とは何か）

- **会議の系譜 =「その回で最も影響の大きかった採択論文が、どこから来て何を生んだか」**。分野別の小さな系譜（クラスタ）は焦点のタグで `clusters` に分けるだけにして、別の成果物にはしない
- **種**: その回の目録の論文を S2 の被引用数で並べた上位 12 本（`--seeds`）。S2 の会場検索 1 回で順位を取り、目録の行と arXiv id、なければ正規化した題名の完全一致で結ぶ（題名が目録側・検索側のどちらかで重複したら結ばない）。サーベイは種にしない。順位は `data/state/lineage-cache/conference_seeds.json` に 30 日保存し（上位 300 件）、その間の作り直しは同じ種になる
- **祖先・子孫**: 種ごとに S2 の参考文献（影響ありの印 → 被引用数の順に 6 本）と引用している論文（被引用数の順に 6 本）。その後、今回読んだ参考文献リスト（種と子孫）でグラフ内の引用をすべて辺にする（cross-node）。辺の無い論文と種は落とす
- **関係の根拠はテーマと同じ**（`theme/noLlmRelation.ts::classifyPairApiOnly`）: 題名の版 → S2 の引用文の規則（任意で arXiv HTML の引用文）→ LLM なしの規則 → `api_citation`。LLM は使わない（切り替えも置かない）。強い関係には引用文の手がかりが要る（D5）
- **身元**: ノードの id は S2 の paperId。焦点は目録の `paper_id` を `seed_paper_id` に持ち、目録の OpenReview id と S2 の arXiv / DOI を別名に持つ（他のノードと重なる別名は付けない）
- **公開の検査はテーマと同じ**: 会議の行にもテーマの自動検査（`evidence_classified_rate`・`edge_density`・`node_count`・`review_share`・`lineage_relation_count`）を同じ基準値で掛け、`generator_current` は新しい方針キー `conference_min_generated_at`（2026-10-12T14:00:00Z）で判定する（`conferenceGateFromPolicy`）。旧生成器の成果物は契約を通っても公開されない。監査が無ければ「未監査」で公開
- **書き込み前の検査もテーマと同じ**: 会場検索の失敗は終了コード 4（公開中のファイルはそのまま）、展開の失敗による縮小も 4、分類率が基準未満は 5、R2-37 の置き換え防止（公開中の会議の系譜を blocked になる版や半分未満のノードの版で置き換えない）は 6（`--allow-shrink` で縮小だけ許す）。`publishGuard.ts` は対象（theme / conference と目録 id）を受け取るようにした
- **抄録**: 公開するのは目録の抄録のうち CC0 / CC-BY のもの（焦点だけ）。S2 の抄録は判定（サーベイの判定など）に読むが書き出さない
- **ワークフロー**: 作り直しは手動の `conference-lineage-regen.yml`（入力 `conferences` 必須、`allow_shrink`）。`collect-weekly.yml` の系譜の手順も同じ CLI・同じ既定値で呼ぶ（引数を渡さない＝一致をワークフローの約束テストで確認）。週次は **すでに新しい生成器の系譜を持つ会議だけ**を作り直し、新しい会議は手動の作り直しで始める。どちらも LLM のキーを読まない

### 結果（ICML 2025、ローカル、S2 キーなし）

- 138 ノード / 367 辺（`baseline_only` 349・`extends` 17・`contrasts` 1）、焦点 12（すべて目録の行に結びつき OpenReview の別名あり）、根拠は `s2_context_rule` 364・`api_citation` 3（分類率 100%）、レビューの割合 0.072、cross-node で 239 辺
- 品質表では **未監査**（自動検査はすべて通過、`golden_fixture` は unknown）。他の行の区分は変わらない（監査済み 4・未監査はテーマ 1 ＋ ICML 2025）
- S2 への要求は 103 回（429 が 7 回、待って再試行）、約 3 分。順位を保存した後の作り直しも 114 回（参考文献・引用のリストは毎回取り直す）で、**辺は 1 本も変わらず**、違いは被引用数の数件の増減だけだった
- **残る問題（監査の前に直すべきもの）**: `extends` 17 本のうち「X を土台に拡張した」と読めるのは Hi Robot → MemER、π0 → Hi Robot など数本で、多くは「ベンチマーク／枠組み X を使う（we adopt X）」という利用の文だった。これはテーマと同じ規則（`s2_context_rule` の adopt / follow の扱い）の問題で、テーマにも同じ偏りがある（上の R2-22・R2-23 のメモ）。また 1937 年のノードや、2024 年の論文が 2025 年の種を `extends` する年の逆転（改訂された preprint）が 1 本ある。未監査で出すことはできるが、監査（D5）では誤りになる辺が多い見込み。規則の直しはテーマと一緒に行う（別の項目）
- ICLR 2026 は S2 の会場の付け方が未確認（この作業では要求していない）。最初の手動の作り直しで `edition ranking: … matched=` の行を見る

### deep の系譜（14 件）について

**廃止を推奨する**。理由: (1) どのワークフローも作っていない（生成器は LLM 版のみ）、(2) ICLR 2026 の目録に arXiv id が無いので、arXiv で結ぶ manifest の身元検査は作り直しても通らない、(3) 会議の系譜の焦点 1 本の周辺がほぼ同じ情報を持つ。進め方: `data/published/iclr-2026/deep-*.json` と `deep-manifest.json`、web の `/[conf]/deep/` と関連テスト、品質表の deep の行を 1 つの変更で消す（web の経路を消すので利用者の確認を取ってから）。残すなら、`editionLineageCli --seeds 1` 相当の 1 本版として作り直し、manifest を OpenReview id でも結べるように直す必要がある。

### 確認

- テスト: `test/lineage/conference/editionLineage.test.ts`（目録との結び付け、順位の保存、会議の検査、会議の置き換え防止）、ワークフローの約束 `r2-32-conference-lineage-workflows.test.ts`（手動のみ、LLM の鍵なし、collect-weekly との引数・env の一致、終了コード 6、キャッシュの昇格）、システムテスト `conferenceEdition.system.test.ts`（記録した S2 の応答で ICML 2025 を 3 種で作る: 決定的、会議の行に同じ検査、基準を満たせば未監査、置き換え防止で exit 6 とバイト一致、S2 の 503 で exit 4）
- 作り直しの実行（利用者の確認の後）: `gh workflow run conference-lineage-regen.yml --ref develop -f conferences=icml-2025`（ほかの会議は 1 件ずつ、要約の `edition ranking` と区分を見てから）

## 実装メモ（R2-38、「使う」引用を `extends` にしない）

ICML 2025 の会議の系譜（R2-32）の `extends` 17 本のうち、継承と言えるのは 3 本（Hi Robot → MemER、π0 → Hi Robot、ReAct → REMem）だけで、残りは「ベンチマーク X を使う（we adopt Embench [54], a benchmark …）」「X の F1 の計算を使う」「一番使われている枠組み ReAct を使う」「広く使われるプロービングの手法に従う」などの利用の文だった。原因は v3 規則の build の手がかりに `we adopt / use / employ / follow`・`based on` が入っていて、その目的語を見ていなかったこと。D5（強い関係には被引用論文を名指しする手がかりの文が要る）と公開の基準は変えていない。LLM・API の新しい呼び出しはない（すべてキャッシュから）。

R2-38 は `develop` に統合済み（`29fcff6`）。その後の品質表確認で、ICML 2025 の実在する引用先ハブが `popularity_sinks` に数えられ、公開検査を不必要に止める別の問題が見つかった。引用文の出典が記録され、LLM 分類ではない辺は引用根拠を持つものとしてハブ数から除外する修正を `dc957e6` に追加した。LLM 分類辺と根拠のない辺は引き続き数える。回帰テスト `popularitySinkEvidence.test.ts` がこの区別を検証する。この修正は監査規則の補正であり、公開データの再生成・公開を行ったものではない。

### 規則（`classify/apiRelations.ts`、新しい規則 id `phrase_usage` → `uses_resource` → baseline_only）

build の手がかりが被引用論文に当たった文を、次のときは「利用」に下げる。
- **強い手がかり**（extend / build on / extension of / variant・version of / modified / adapted・derived from / inspired by / motivated by / generalize / improve upon / 「our … の particular instance」）は継承として残す。ただしその手がかりの目的語（直後の数語）や受け身の主語が資源・手順の名詞のときは下げる（「inspired by the Embench [54] prompting format」「these extended experiments」「the separation gap experiment is extended to …」）
- **弱い手がかり**（adopt / use / employ / follow / based on / borrow / reuse / leverage）は、次のどれかで下げる
  - 目的語・主語が資源・手順の名詞: benchmark・dataset・task・environment・metric・F1・BLEU・score・calculation・evaluation・protocol・setup・configuration・hyperparameters・experiments・annotations・labels・difficulty levels・toolkit・library・codebase・code・implementation・prompt・template・format・judge・rubric・splits・checkpoints・weights・probing など
  - 同格で資源として紹介される（「X [54], a benchmark designed for …」「V-IRL (…), a real-world navigation task」）
  - 「Following / Inspired by / Based on X, we calculate / compute / measure / evaluate / report / find …」（計測の手順）
  - 目的語が既製の道具（widely-used / standard / most popular / official / default / open-source、「a 2-layer Transformer」、framework）や学習の部品（loss / objective / optimizer / regularizer）
  - 「follow X … and choose / set …」（設定値の踏襲）
  - 被引用論文の題名がベンチマーク・データセット・道具（Bench・benchmark・dataset・suite・toolkit・library・gym・arena など）、引用元の論文の題名が評価の研究（Benchmarking・…Bench・comparative study・evaluating・understanding・「Is … enough」）、または S2 の意図が分かっていて methodology を含まない
- 弱い `based on` は、直後の数語に被引用論文の名前・番号が無ければその文の手がかりにしない（「bootstrap reasoning based on positive traces … (Chu et al., 2025)」）
- `phrase_usage` は否定の手がかり（`phrase_protocol`・`phrase_ablation` と同じ）として扱い、引用文の LLM には回さない

### 評価用の手作業ラベル（`test/lineage/theme/fixtures/relation-usage-eval-r238.json`、`relationUsageR238.test.ts`）

公開中の 6 件（ICML 2025 と 5 テーマ）の強い関係すべてと、規則を通し直して強くなった辺、計 58 本。S2 の引用文・意図・isInfluential（arXiv HTML 由来の辺はその引用文）と、手作業ラベル（genuine / usage（種類つき）/ other / genuine_contrast、判断の分かれるものは borderline）を入れた。監査済み 4 テーマの 28 本は監査の判定（すべて correct）をそのまま使った。ICML の S2 の要旨は公開しない方針なので、要旨は公開中の理由欄に引かれた 1 文だけ。ラベルは論文単位（引用元が被引用論文の方法を土台にしているか）。

| 対象（規則で判定する辺） | 公開中の `extends`（適合率、再現率） | R2-38（適合率、再現率） | `contrasts` 公開中 → R2-38 |
|---|---|---|---|
| ICML 2025 | 3/17 = 0.18、3/3 | **3/3 = 1.00、3/3** | 1/1 → 1/1（V-IRL ← SFT が extends から contrasts に。許容と判定） |
| 監査済み 4 テーマ（FA・GNN・MoE・ViT） | 19/19 = 1.00、19/19 | 19/19 = 1.00、19/19（変化なし） | 3/3 → 3/3 |
| Low-Rank Adaptation（未監査） | 5/7 = 0.71、5/6 | 2/2 = 1.00、2/6 | 3/4 → 3/4 |
| 全体 | 27/43 = 0.63、27/28 | **24/24 = 1.00、24/28** | 7/8 → 7/8 |

- 失った正しい `extends` 4 本はすべて LoRA（SiRA・LoRA-GA・Composing ← LoRA、Q-BLoRA ← QLoRA）。どれも論文としては LoRA の発展だが、規則が引いていた文は「LoRA の既定の設定に従う」「公式のコードと設定に従う」「these extended experiments」などで、継承の手がかりの文ではない（D5 では根拠の誤り）。継承を述べる文（「To increase the capacity of LoRA … we propose SiRA」）には手がかりの語が無い
- 残る判断の分かれ目: REMem ← ReAct（「we adopt a ReAct-style agent」、genuine と判定）、REMem ← HippoRAG 2（F1 の計算に加え、同義の辺を HippoRAG 2 に倣って足す。usage と判定）、ProfBench ← PaperBench（ルーブリックの評価を倣う。usage と判定）

### 影響（オフラインの試算。公開ファイルは書き換えていない）

公開中の各辺を今のキャッシュ（`s2_references.json`・`arxiv_html_contexts.json`、ICML は会議の参考文献キャッシュの S2 要旨）で通し直し、品質表と同じ自動検査（テーマは `themeGateFromPolicy`、会議は `conferenceGateFromPolicy`）に掛けた。

| 対象 | 強い関係 公開中 → 現行規則の通し直し → R2-38 | 公開の検査（強い関係 3 本以上ほか） | 監査 |
|---|---|---|---|
| flash-attention | 4 → 4 → 4 | 通過 | 影響なし（辺・理由欄とも同一。R2-35 の記録で作り直した成果物もバイト一致） |
| graph-neural-network | 4 → 4 → 4 | 通過 | 同上 |
| mixture-of-experts | 7 → 7 → 7 | 通過 | 同上 |
| vision-transformer | 13 → 13 → 13 | 通過 | 同上 |
| low-rank-adaptation | 11 → 11 → 6（extends 7 → 2、contrasts 4 のまま） | 通過 | 未監査 |
| icml-2025 | 18 → 17 → 4（extends 17 → 3、V-IRL ← SFT が contrasts に） | 通過（4 本） | 未監査 |

- ICML の通し直しでは PropRAG ← HippoRAG 2 の contrasts が消えるが、これは要旨の取り方の差（公開時は S2 の要旨、キャッシュに無い）で R2-38 とは関係がない。本番で作り直せば残る見込みで、その場合 ICML は強い関係 5 本
- LoRA の通し直しでは公開中と 2 本ずれる（Composing の要旨・SoRA の要旨。公開時と節点の要旨が違うため）。R2-38 の差は上の 7 本
- 会議の生成器は関係で節点を落とさない（null の辺だけ落とす）ので、ICML の節点・辺の数は変わらない。テーマは強い関係で弱い入り口の節点を残す（R2-30・R2-35）ので LoRA の作り直しでは節点が減る可能性がある（R2-35 の記録は depth 2 の分が足りず、完全な作り直しの試算はできなかった）
- 監査済み 4 テーマは作り直しても監査は無効にならない（出力が変わらない）。作り直しが要るのは ICML 2025（`conference-lineage-regen.yml`）と LoRA（`regen-themes.yml`）の 2 件で、どちらも未監査

### 確認

- テスト: `relationUsageR238.test.ts`（評価用ラベルで ICML と全体の適合率 0.9 以上、監査済みの 28 本が変わらない、usage の 13 本が extends にならない、`usageReason` を評価用の実際の文で確認）、既存の R2-22〜R2-28 の評価テストはそのまま通る。システムテスト `conferenceEdition.system.test.ts` の記録（ICML 2025 の 3 種）は、強い関係 2 本がどちらも利用の文（「we adopt V-IRL …, a real-world navigation task」など）だったので、未監査に届くことを確かめる緩い方針の最小本数を 2 → 0 にした（厳しい方針で `lineage_relation_count` だけが落ちることは同じ）
- 試算の道具（作業用、リポジトリ外）: 公開中の辺の通し直し・キャッシュ全体の比較・R2-35 の記録での作り直し

## 実装メモ（R2-39、手がかりの係り先と「使う」引用の追加）

公開した NeurIPS 2025 の会議の系譜（136 論文・590 関係）の `extends` 44 本を手で判定すると、継承と言えるのは 12 本だけだった。誤りの多くは R2-38 の「使う」ではなく、手がかりの係り先の取り違え: 複数の論文を引く文で手がかりが別の論文に掛かる（「We adopt enhancements of GRPO [16] proposed by DAPO [4]」を DeepSeekMath に、「We adopt the zero residual-block initialization [13], which adaLN-zero [35] also follows」を DiT に）、自分の節への言及（「building on the observations … discussed in Section 3」を引用している 3 本すべてに）、第三者が主語（「Flow Matching methods [28, 1, 30] extend this framework」）、拡張の行き先（「can readily extend to … PPO [37]」）。D5 と公開の基準は変えていない。LLM・API の新しい呼び出しはない。

### 規則

- **係り先（`citedTarget.ts::cueGovernor`）**: 手がかりの目的語（手がかりの後ろ、括弧の外の「,」「;」「.」や which / while などまで、最大 12 語）で最初に出る引用（番号・著者年・被引用論文の名前）が被引用論文のものなら係る。別の論文が先なら係らない。「proposed by / introduced in / released by X」があれば X が持ち主。節・図・表・式・付録・アルゴリズムの番号や、引用のない this / these / the former は自分（self）。能動の extend / build on などの主語の節に引用があり we / our が無ければ第三者。extend・generalization の後の「to X」は行き先。目的語が 12 語以上で引用が無ければ遠すぎる。手がかり自体が被引用論文を含む（「Following [39], we …」）なら係る。どれでもなければ従来の節単位の判定。「such as / e.g. / including」の列挙は列挙全体に係る（Reformer ← SMYRF の unlike を保つ）
- **引用の無い文**: これまで手がかりは無条件に被引用論文に係るとしていたが、被引用論文の名前が手がかりの範囲にある時だけにした（「Building upon this, we introduce VRPO」「Based on the setup in Section 4.3」「based on GURU」）
- **別名**: 分野の語だけの題名の前半（「Reinforcement Learning: A Survey」）や先頭語の flow / diffusion / reinforcement / generative は論文の名前にしない
- **「使う」の追加（`apiRelations.ts::usageReason`、`phrase_usage`）**: 名詞に analyses・practices・recipes・training data などを追加。弱い手がかりで、公開モデル（「Qwen-14B model」「-Instruct」「models released by」「publicly released」）、役割（「as the RL algorithm / testbed / baseline」）、値の指定（「= 0.28」「10% probability」「t ∈ [30, 40]」）は利用。「Following / Inspired by / Based on / Building on X, …」の主節の先頭が資源・設定（prompt template、all experiments、the standard GRPO framework）なら強い手がかりでも利用。引用符の中（「“<think>…</answer>” template」）は 1 語に数える
- **論文でない記録（`shared/bogusRecord.ts`、会議の系譜の生成器）**: 題名が 1〜2 語の普通の単語だけで、年・著者 2 人以上・会場のどれかが無いか会場が辞書・定義集（"Definitions"・Qeios など）の記録は節点にしない。S2 が DAPO（「An Open-Source LLM RL System」）への参照を Qeios の定義項目 "Open Source" に結び付け、DAPO の引用文が載った辺が 2 本できていた。"Deep learning"（Nature）や年・著者の無い "The Claude 3 Model Family" は残す

### 評価（`test/lineage/theme/fixtures/relation-cue-target-eval-r239.json`、`relationCueTargetR239.test.ts`）

NeurIPS 2025 の extends 44 本に手でラベルを付けた（genuine 12・usage 15・misattributed 8・self_ref 6・third_party 1・other（論文でない節点）2。判断が分かれるものは borderline）。genuine には継承を述べる文の一部（`genuine_evidence`）を付け、引用文がそれでない extends は正解に数えない厳しい採点もした。R2-38 の 58 本と合わせて採点する。

| 対象 | 公開中の `extends`（適合率、再現率） | R2-39（適合率、再現率） |
|---|---|---|
| NeurIPS 2025 | 12/44 = 0.27、12/12 | **11/11 = 1.00、11/12**（厳しい採点も 11/11。論文でない節点の 2 本は生成器が落とす） |
| ICML 2025 | 3/17 = 0.18 | 3/3 = 1.00（R2-38 と同じ） |
| 監査済み 4 テーマ | 19/19 | 19/19（変化なし） |
| Low-Rank Adaptation | 5/7 | 2/2（R2-38 と同じ） |
| 合計（R2-38 + R2-39） | 39/87 = 0.45、39/40 | **35/35 = 1.00、35/40** |

- 失った genuine 1 本: Open-Reasoner-Zero ← DeepSeek-R1。継承を述べる文は「This two-stage approach follows DeepSeek-R1 [2]」だけで主語が一人称でない。公開中の根拠の文（「We adopt the PPO [4] …, diverging from the GRPO used in DeepSeek-R1-Zero [2]」）は PPO に掛かる誤り
- MiMo ← DeepSeekMath は残り、根拠の文が見出しの「… with Extended Generation Budget …」から「We employ a modified version of GRPO …」に変わる
- 判断の分かれ目（borderline）: 「we adopt GRPO as the RL algorithm」「We adopt the PPO as the core RL algorithm」を利用とした（R2-38 の「the most popular framework, ReAct」と同じ扱い）。「Inspired by the derivation of VP-SDE」（CPS ← Score SDE）、「architecture follows DiT, except the modifications」（Transition Models ← DiT）、「self-rollout … following (Yang et al., 2026)」（WorldPlay ← LongLive）は継承とした

### 影響（オフラインの試算。公開ファイルは書き換えていない）

公開中の各辺を今のキャッシュ（`s2_references.json`・`arxiv_html_contexts.json`、会議は参考文献キャッシュの S2 要旨）で develop の規則と R2-39 の規則で通し直した。キャッシュの全ペア（S2 1,669 組・arXiv HTML 134 組）も両方の規則で比べた。

| 対象 | 強い関係 公開中 → develop の規則 → R2-39 | 公開の検査 | 監査 |
|---|---|---|---|
| flash-attention / graph-neural-network / mixture-of-experts / vision-transformer | 4 / 4 / 7 / 13 → 同じ → 同じ | 通過 | 影響なし（全辺の関係・理由欄が develop の規則の通し直しと同一。キャッシュの全ペアでもこの 4 テーマの関係・引用文は 1 つも変わらない） |
| low-rank-adaptation | 5 → 6 → 7（VeRA ← LoRA が contrasts: 「Unlike Hu et al. (2022), who used …, we introduce …」） | 通過 | 未監査 |
| icml-2025 | 5 → 4 → 5（Igniting VLMs ← Hi Robot が contrasts: 「Unlike pipeline designs … (e.g., … Hi Robot (64) …), we adopt …」） | 通過 | 未監査 |
| neurips-2025 | 48 → 47 → 15（extends 13・contrasts 2）。論文でない節点の辺を除くと 14 | 通過 | 未監査 |

- NeurIPS の 14 本のうち Video-R1 ← DeepSeek-R1（要旨の「Inspired by DeepSeek-R1's success …」）は通し直しで要旨が入った時だけ出る。本番で作り直すと 13〜14 本の見込み。どれも強い関係 3 本以上を保つ
- 「論文でない記録」は NeurIPS の "Open Source" だけに当たる（公開中の 15 件の系譜、678 節点）。作り直すとその枠には参考文献の次の順位の論文が入る（オフラインでは参考文献の一覧がキャッシュに無いので試算できない）
- 監査済みのテーマの R2-35 の記録（作り直しの再生）は作業用ディレクトリの整理で消えていたので、作り直しのバイト一致は確かめていない。上の全辺の一致とキャッシュ全ペアの比較で、作り直しの入力（関係）が変わらないことを確かめた
- 作り直しが要るのは NeurIPS 2025（`conference-lineage-regen.yml`）。ICML 2025 と LoRA は contrasts が 1 本増えるだけなので急がない

### 確認

- テスト: `relationCueTargetR239.test.ts`（NeurIPS の 44 本: 適合率 0.9 以上（厳しい採点も）、誤った係り先・自分への言及・第三者の 15 本が extends にならない、usage は gold か許容の範囲、MiMo の根拠の文、`cueGovernor`・`usageReason`・別名・`isBogusPaperRecord` を実際の文で確認）。R2-22〜R2-38 の評価テストはそのまま通る（R2-23 の Reformer ← SMYRF の unlike は列挙の扱いで保つ）
- 試算の道具（作業用、リポジトリ外）: 公開中の辺の通し直し、キャッシュ全ペアの比較、評価セットの採点

## 決めたこと（2026-10-20、ユーザー「どんどん進めて下さい」= 推奨案で承認）

| # | 判断 | 決定 | 理由 |
|---|---|---|---|
| D-R2-40 | 規則で決める強い関係（拡張・対比・置き換え）の扱い | ★A: 判定は強い言い回し（build on / build upon / extend / variant of / adaptation of / unlike / in contrast to / replace など）が引用先に係るときだけにする。弱い言い回し（adopt / use / follow / based on / inspired by）は「引用のみ」。画面では強い関係を「引用文から推定した候補」として引用文と一緒に見せ、断定しない | R2-38・R2-39 の規則追加後も、新しい分野（CVPR 2025）で拡張の正しさが約 4 割。分野ごとの言い回しを足し続けても終わらないため、適合率を優先し、表示も控えめにする |
| D-R2-41 | deep の系譜（ICLR 2026 の 14 件） | 廃止する。ファイル、manifest、`/[conf]/deep/` のページとテストを削除 | 作る仕組みが LLM 版しかなく、OpenReview の ID だけの一覧では公開の検査を通らない。会議の系譜で同じ内容が見られる |

保留（ユーザーの確認待ち）: 監査済みテーマを作り直したときに「未監査」へ戻して公開を続けるか（公開範囲が変わるため）、sprintf-js の Dependabot 通知を tolerable_risk で閉じるか（外部操作）。

## 実装メモ（R2-40、強い言い回しだけで強い関係を決める）

D-R2-40（ユーザー承認、2026-10-20）の実装。LLM・API の新しい呼び出しはない。D5 と公開の基準（強い関係 3 本以上など）は変えていない。画面の「引用文から推定した候補」の表示は別の作業（web 側）で行う。

### 規則（`classify/apiRelations.ts`・`classify/citedTarget.ts`）

- **強い言い回し**（`STRONG_BUILD_CUES`）: build on / build upon / built on top of、extend X、extension / variant / version / adaptation / modification / instantiation / application of X、adapted / derived from X、generalize / subsume X、improve upon X、「our … の particular instance」、「our modified X」（`ownVariantOf`）。これが被引用論文に係るときだけ `builds_on`（→ `extends`）にする。これまでの build の判定（R2-23 の一人称・係り先）を狭めるだけで、広げない（両方を満たす時だけ）
- **弱い言い回し**（`WEAK_BUILD_CUES`）: adopt / use / employ / leverage / utilize / borrow / reuse / modify / adapt、follow(ing)、based on、inspired by、motivated by。被引用論文に係っても `uses_resource`（規則 `phrase_usage`、baseline_only）。同じ文に対比・比較の手がかりがあればそちらを優先する
- 強い言い回しの上に R2-38・R2-39 の判定を残す: 目的語が資源・手順（「built on top of the X library」「these extended experiments」）、計測（「…, we calculate」）、同格の資源、主節の資源・既定の設定、係り先（別の論文・自分の節・第三者）。次を加えた
  - 強い言い回しの目的語が公開モデル（「builds upon a pre-trained LLM model [53]」）、他の研究の知見（「We build on recent studies (A; B) which identify …」）、モデルの大きさの版（「the ViT-large version of DepthAnythingV2 [38]」）なら利用
  - 被引用論文の題名がデータセット・ベンチマーク（「ImageNet: A large-scale hierarchical image database」）なら強い言い回しでも利用（これまでは弱い言い回しのみ）
  - 係り先（`cueGovernor`）: 「extend X with / using / via Y」の Y は道具（被引用論文が with より前に無ければ係らない。「We extend the patch-level pathway with MM-DiT blocks [9]」）、同格の版は前の論文のもの（「LightningDiT (Yao et al., 2025), a variant of DiT」）、関係節の主語が別の論文（「Point3R [95] and StreamVGGT [106], which extend CUT3R and VGGT [87]」）、別の論文を説明する分詞（「GenEx [33], a … model built upon stable video diffusion [5]」）は第三者
  - 名詞だけの「generalization」（能力の意味）と「modification of + 動名詞」は手がかりにしない
  - 「While X …, we / our …」の対比は、被引用論文が while の節にある時だけ対比にする（「While a common practice involves SDEs, we adopt CPS [40]」は CPS との対比ではない）
- **消した規則（強い言い回しだけの判定で不要になったもの）**: R2-28 の「…, which we also follow」、R2-38 の弱い言い回し専用の判定（既製の道具・学習の部品・論文の種類のうち評価研究・S2 の意図）、R2-39 の弱い言い回し専用の判定（公開モデル・役割の as・値の指定・follow and set）、弱い based on の係り先の判定。`usageReason` は強い言い回しの文だけを受け取る

### 評価（`test/lineage/theme/fixtures/relation-strict-eval-r240.json`、`relationStrictR240.test.ts`）

公開中の CVPR 2025（2026-10-13T17:25:07Z）と ICLR 2025（2026-10-13T16:50:32Z）の、規則で決めた強い関係すべて（extends 32 + 18、contrasts 2 + 4。CVPR の title_version の supersedes 1 本は対象外）に論文単位の手作業ラベルを付けた。CVPR の extends: genuine 9・usage 20・misattributed 3、ICLR の extends: genuine 3・usage 13・other 2（知見・系統の例）、contrasts: genuine_contrast 5・other 1（「Unlike existing benchmarks (A; B; C)」、contrasts も許容）。genuine には継承を述べる文の一部（`genuine_evidence`）を付けた。R2-38・R2-39 の評価セットと合わせて採点した（「develop の規則」= R2-39 の規則、いずれも公開時と同じ入力）。

| 対象 | extends 公開中（適合率、再現率） | develop の規則 | R2-40 | contrasts develop → R2-40（適合率、再現率） |
|---|---|---|---|---|
| CVPR 2025 | 9/32 = 0.28、9/9 | 9/32 = 0.28、9/9 | **6/6 = 1.00、6/9** | 2/2、2/2 → 2/2、2/2 |
| ICLR 2025 | 3/18 = 0.17、3/3 | 3/18 = 0.17、3/3 | **1/1 = 1.00、1/3** | 4/4、3/3 → 4/4、3/3 |
| NeurIPS 2025 | 12/42 = 0.29、12/12 | 11/11 = 1.00、11/12 | 5/5 = 1.00、5/12 | （ラベルなし） |
| ICML 2025 | 3/17 = 0.18、3/3 | 3/3 = 1.00、3/3 | 2/2 = 1.00、2/3 | 1/1、0/1 → 1/1、0/1 |
| 監査済み 4 テーマ | 19/19 | 19/19 | 8/8 = 1.00、8/19 | 3/3、3/3 → 3/3、3/3 |
| Low-Rank Adaptation | 5/7 = 0.71、5/6 | 2/2 = 1.00、2/6 | 1/1 = 1.00、1/6 | 3/4、3/3 → 3/4、3/3 |
| 合計 | 51/135 = 0.38、51/52 | 47/85 = 0.55、47/52 | **23/23 = 1.00、23/52** | 13/14 = 0.93、11/12 → 13/14 = 0.93、11/12 |

- 引用文が継承を述べる文かも確かめる厳しい採点でも全対象で 1.00
- contrasts の誤り 1 本は LoRA ← DyLoRA（「unlike LoRA paper … which they count only LoRA specific parameters」、数え方の違い）で、R2-38 から変わらない。ICML の 0/1 は PropRAG ← HippoRAG 2（要旨の取り方の差、R2-38 のメモ）
- 失った genuine（再現率の低下）は、継承が弱い言い回しでしか書かれていない辺: CVPR の MoVieS ← VGGT（「MoVieS is built on … VGGT」は主語が手法名で一人称でない）、STream3R ← DUSt3R（「We reformulate DUSt3R」）、MonSter++ ← IGEV（「follows IGEV」）、ICLR の TC-Light ← IC-Light（「we adapt IC-Light into a … video diffusion model」）、LoopFormer ← Saunshi et al.（「we follow the overall approach of …」）。NeurIPS の LLaDA → MMaDA（「we adopt the … strategy introduced in LLaDA」）など、テーマの V-MoE ← GShard（「Following [39], we place the MoEs …」）なども同じ。D-R2-40 は適合率を優先する判断なので、これらは引用のみになる
- R2-23 の規則の例（rule cases）にあった既知の誤り（MAE ←「Following [15], we adopt an extra BatchNorm layer」）も弱い言い回しなので消えた

### 影響（オフラインの試算。公開ファイルは書き換えていない）

公開中の各辺を今のキャッシュ（`s2_references.json`・`arxiv_html_contexts.json`、会議は参考文献キャッシュの S2 要旨）で develop の規則と R2-40 の規則で通し直し、品質表と同じ自動検査に掛けた。R2-40 で新しく強くなった辺は 1 本もない（強い関係は develop の規則の部分集合）。

| 対象 | 強い関係 公開中 → develop の規則 → R2-40 | 公開の検査（3 本以上ほか） | 監査 |
|---|---|---|---|
| flash-attention | 4 → 4 → 3（supersedes 3 のみ） | 通過（ちょうど 3 本） | 監査済みの強い関係 4 本のうち弱い言い回しは 1 本（Blackwell 版 ← FA-2「We follow the FlashAttention algorithms」） |
| graph-neural-network | 4 → 4 → 4 | 通過 | 弱い言い回し 0 本 |
| mixture-of-experts | 7 → 7 → 3（extends 1、contrasts 2） | 通過 | 7 本のうち 4 本（V-MoE ← Shazeer「inspired by」、Expert Choice ← Shazeer「we adopt the idea」、Switch ← GShard「which we also follow」、V-MoE ← GShard「Following [39]」） |
| vision-transformer | 13 → 13 → 7（extends 5、contrasts 1、supersedes 1） | 通過 | 13 本のうち 6 本（TransUNet・PVT・ViViT・RevViT ← ViT、SwinIR・Swin-Unet ← Swin。following / follow / inspired by / based on / motivated by） |
| low-rank-adaptation | 5 → 7 → 6（extends 1、contrasts 5） | 通過 | 未監査（MultiLoRA ← LoRA「we follow [6] to use …」が落ちる） |
| icml-2025 | 5 → 5 → 4（extends 2、contrasts 2） | 通過 | 未監査（REMem ← ReAct が落ちる） |
| neurips-2025 | 14 → 14 → 7（extends 5、contrasts 2） | 通過 | 未監査 |
| iclr-2025 | 22 → 22 → 4（extends 1、contrasts 3） | 通過 | 未監査 |
| cvpr-2025 | 35 → 35 → 9（extends 6、contrasts 2、supersedes 1） | 通過 | 未監査 |

- 監査済み 4 テーマは作り直さない（監査が入力の sha256 に結び付いているため）。作り直すと、合計 28 本の監査済みの強い関係のうち 11 本（FA 1・MoE 4・ViT 6）が引用のみになる。どれも監査では「正しい」だったが、根拠の文は弱い言い回し。ViT と MoE は 3 本以上を保ち、FA はちょうど 3 本（supersedes だけ）
- 会議の生成器は関係で節点を落とさないので、会議の節点・辺の数は変わらない。LoRA は強い関係が弱い入り口の節点を残すため（R2-30・R2-35）、作り直しで節点が減る可能性がある（publish guard が半分未満を拒否する）
- 作り直しの対象（未監査、1 件ずつ、各回の後に `python3 scripts/strong_edges.py https://paperpilot.pages.dev/<id>/lineage.json` で強い関係の引用文を読む）: `gh workflow run conference-lineage-regen.yml --ref develop -f conferences=cvpr-2025` → `iclr-2025` → `neurips-2025` → `icml-2025`、テーマは `gh workflow run regen-themes.yml --ref develop -f themes="Low-Rank Adaptation"`

### 確認

- テスト: `relationStrictR240.test.ts`（56 本のラベル、各対象の extends 適合率 0.9 以上（厳しい採点も）と最低の正解数、contrasts 適合率、弱い言い回しの実際の文 16 本が `builds_on` にならない、強い言い回しの文 7 本は `builds_on`、`cueGovernor` の第三者・道具・同格、`usageReason` の公開モデル・知見・大きさの版、ImageNet、while の対比）。R2-22〜R2-39 の評価テストは、弱い言い回しで決まっていた辺の期待を「引用のみ」に直し（一覧で固定）、強い言い回しに置き換えた文で同じ経路（arXiv HTML の帰属、要旨の build）を確かめる形にした。システムテスト `regenGuard.system.test.ts` の記録（FA の作り直し）は強い関係が 4 → 3 本になり、拒否の理由の数字だけ直した
- 通したもの: pipeline の単体テスト（266 ファイル）、システムテスト（`failureInjection.system.test.ts` の Hugging Face 4 件は develop でも同じく失敗する。2026-10-19 の `code-links.json` 更新でキャッシュが新しく、HF への問い合わせが起きないため。R2-40 とは無関係）、core、typecheck、biome、`auditLineageQualityCli.ts`（FAIL なし）
- 試算の道具（作業用、リポジトリ外）: 評価セットの採点、公開中の辺の通し直し（develop / R2-40）


### R2-40 の反映（2026-10-21）

新しい判定で作り直し、すべて未監査で公開中: CVPR 2025（143 論文・強い関係 10）、ICLR 2025（130・5）、NeurIPS 2025（135・9）、ICML 2025（138・5）、Low-Rank Adaptation（91・6）。NeurIPS 2025 はキーなし S2 の 429 で 3 回続けて取得が欠け（exit 4、公開版は保持）、会議の作り直しだけ S2 の再試行を 10 回に増やして（`PAPERPILOT_S2_MAX_ATTEMPTS`）通した。監査済みの 4 テーマは作り直していない。


### R2-42 強い関係の誤り 3 型（2026-10-23）

ICCV 2025・EMNLP 2025 を公開した後、強い関係 13 本の引用文を手で読んだ。正しいのは 9 本（約 69%）。誤り 4 本の型と対応:

| 型 | 例 | 対応 |
|---|---|---|
| 新しい評価セットを既存のデータセットの拡張として紹介する文 | PixelThink ← LISA（「ReasonSeg の extended version」） | `INTRODUCED_RESOURCE` → `phrase_usage` |
| 形容詞が続く対象を comma で切って使用名詞を見落とす | When Users Change Their Mind ← WebArena（「high-quality, human-verified tasks from WebArena-Lite」） | `objectWindow` が形容詞の comma を越える |
| 比較の列挙の中の対比 | Think Right ← AdaptThink（「Different from the above baselines」） | `BASELINE_LIST_CONTRAST` → `compares_with`（対比にしない） |
| 手法名のある対象の引用（残り 1 本） | WebAgent-R1 ← WebRL（「an extension of GRPO (Qi et al.)」） | 未対応（名前から論文を引く表が要る。`relationR242.test.ts` に `it.fails` で記録） |

- テスト: `relationR242.test.ts`（11 本。3 本は赤→緑、1 本は既知の漏れ）。`test/lineage` 全体（1,336 本）も通過。
- 通し直し: 公開中の強い関係 71 本（会議 8、テーマ 5）を新旧の規則で比べた。変わったのは上の 3 本だけで、監査済みの 4 テーマは変化なし。

- 反映（2026-10-23）: ICCV 2025 と EMNLP 2025 を作り直した（ともに未監査で公開中）。ICCV 2025 は強い関係 7 → 6（PixelThink ← LISA が消えた）、EMNLP 2025 は 6 → 4（Think Right ← AdaptThink、WebArena の件が消えた）。残る誤りは WebAgent-R1 ← WebRL の 1 本（既知の漏れ）。EMNLP 2025 は公開の下限（3 本）に 1 本の余裕。2026 年開催の AAAI・ICLR と ACL 2025 は強い関係が 3 本未満で非公開のまま（Semantic Scholar の上位論文と目録の一致が少ない）。


### R2-43 サイトから入力した分野の家系図（2026-10-23）

Retrieval-Augmented Generation を実際にフォームから依頼して確かめた。

| 事実 | 内容 |
|---|---|
| 所要時間 | 入力から公開の処理の終わりまで 32 分（生成ジョブ約 17 分）。最初の試行は生成ジョブの 15 分の上限に当たり、家系図の生成が終わった直後に打ち切られて何も出なかった |
| 区分 | 論文 84・関係 295、強い関係 0 → 公開の下限（3）に届かず blocked。引用文が取れたのは 1,314 組のうち 184 組（キーなし S2 の 429 が 68 回） |
| 論文の選び方 | 中核は入るが、被引用 3〜40 の応用事例が多く混ざる。OpenAlex の記録の誤り（Self-RAG に別論文の著者・DOI、RAGAS の題名が別論文）が残る |

決定（ユーザー承認）: 強い関係が少ない分野も「関係の判定が少ない」と明記して未監査で公開する。実装: `theme_min_lineage_edges` = 0、会議は `conference_min_lineage_edges` = 3、ページの注記（`fewRelationsNote`）、上限・待ち時間・文言を 40/50 分に揃えた。

未対応（次の作業）: 論文の選び方（応用事例の足切り）、OpenAlex の記録の誤り（著者・DOI・題名を S2 で直す）、名前から派生を推定する規則（LoRA で評価すると適合率が約 7 割で、強い関係には足りない）、失敗時の画面の説明。

### R2-44 OpenAlex の記録の誤りを S2 で直す（2026-10-23）

RAG の系譜で見つかった 2 種類の誤りを、論文ごとの Semantic Scholar の引用数の取得（`s2CitationCounts.ts`、250 件ずつ）と同じ呼び出しで直す。`fields` に `title,authors.name` を足し、arXiv id を持つ論文だけを対象にする（arXiv id は OpenAlex の記録とは独立した同一性の手がかり。DOI だけの論文は直さない）。

| 誤り | 例 | 対応 |
|---|---|---|
| 著者が別の論文のもの | Self-RAG に Quanzhi Fu ほか、DOI は 2026 年の別論文 | S2 の著者と姓が 1 つも合わない → 著者を S2 のものにし、その記録の DOI（別の論文のもの）を外す |
| 題名が別の論文のもの | RAGAS（arXiv 2309.15217）が「Design and Evaluation of a RAG Architecture for OWASP…」 | 既存の `titlesDisagreeStrongly` か、語の重なりが半分未満 → 題名を S2 のものにし、別の記録から来た要約も消す |

キャッシュ（`s2_citation_counts.json`）の項目に `t`（題名）と `a`（著者）を足した。`t` のない古い項目は 1 度だけ取り直す。直した件数はログの `identity corrected=` に出る。
未対応: 論文の選び方（被引用が少ない応用事例の足切り。評価用データが先に要る）、失敗した依頼の再入力（進行中の記録が 50 分残る）。

### R2-45 低インパクトの末端を落とす（2026-10-23）

依頼した分野には、題名の語は合っても、グラフの中の誰からも引用されず、被引用も少ない応用事例（大学のチャットボット、製造の品質管理など）が混ざり、系譜を薄めていた（RAG 84 件のうち約 14 件）。`lowImpact.ts::pruneLowImpactLeaves` を、弱い入り口の検査（R2-30）と古い論文の検査（R2-35）の後に 1 回だけ掛ける。

- 落とす条件（すべて）: 種でも焦点でもない／被引用 30 未満／1 年以上前の論文／グラフの誰からも引用されない／辺に強い関係（extends・supersedes・contrasts・successor）がない。
- 公開中の系譜への試算（落ちる数）: RAG 14/84、LoRA 10/91、MoE 3/21（Speechmoe2 ほか応用事例）、FlashAttention・ViT・GNN は 0。監査済みの 4 テーマは作り直さないので変わらない。
- 1 回だけにする理由: 末端を落とすと別の節点が末端になるが、規則を予測できる形に保つため、その分は次の作り直しに任せる。

### R2-46 実験の道具の説明は拡張ではない（2026-10-24）

サイトから入力した Diffusion Models（21 論文、強い関係 3）の読み取りで見つかった 4 つ目の型。SVDiff ← Latent Diffusion が「extends」だった。S2 の引用文 8 件を全部渡したときだけ、「Our main experiments were conducted using StableDiffusion [51], which is a popular variant of latent diffusion models」が、マーカー [51] が被引用論文に解決されて「variant of」の強い手がかりとして効いていた（1 件ずつ渡すと `context_no_cue`）。実験をどの道具で行ったかの説明なので、拡張ではなく利用。

- 対応: `EXPERIMENT_TOOL`（「experiments were conducted using / we conduct experiments with / the model we experiment with / conduct our experiments based on」）に当たり、かつ first-person の extend / build の動詞がない文は `usageReason` = `experiment_tool`（`phrase_usage`）。
- テスト: `relationR242.test.ts` に S2 の 8 件の引用文を全部入れた RED→GREEN の事例と、実験の文の中の「we extend」が拡張のまま残る事例を足した。`test/lineage` 1,346 本が通過。公開中の強い関係 72 本の通し直しで変わるものはなし。
- 同じ読み取りで、強い関係 3 件のうち 2 件は「基礎文献リストに基づく規則」（`foundational_allowlist`）の拡張だった（引用しているだけ）。根拠の文は画面に「基礎文献を引用しており…拡張として残している」と出る。件数にも入るので、強い関係の数は「引用文から確かめた関係」より多く見える。扱いは未決定（既存の監査済みテーマが使っている規則のため、勝手に変えない）。

### R2-47 失敗した依頼を画面に出し、再依頼できるようにする（2026-10-24）

画面（`ThemeRequestForm`）は 6 回の確認ごとに Worker の `GET /api/themes/status` を呼んで失敗・中止の実行を表示する作りだったが、Worker 側の status は何も返さない休止状態（503）だった。そのため、失敗した依頼は画面にそのまま「生成中」と出続け（最後は 50 分の待ち時間切れ）、進行中の記録（50 分）が再入力を失敗した実行に誘導していた。

- 実装（`apps/api/src/lib/run-status.ts`）: 配信に使う PAT（`actions:write` は読み取りを含む）で theme-on-demand の最近の 30 実行を読み、題名の末尾が依頼 ID の実行を公開用の形（status・conclusion・html_url・時刻・題名）に絞って返す。依頼 ID ごとに 15 秒だけ覚え（isolate ごと）、画面が数秒ごとに聞いても GitHub への呼び出しは 15 秒に 1 回。取れないときは従来どおり 503。
- status 路（`GET /api/themes/status?request_id=…`）: 依頼 ID が正しい形でなければ 400、実行が見つかれば `{ok, status: "run", run}`、GitHub に聞けなければ 503。画面側は変更なし（`failureFromRun` が「生成に失敗しました / 生成が中止されました / 生成がタイムアウトしました」を出す）。
- 再依頼: 進行中の記録がある分野を再送信したとき、その実行が終わっていて成功でなければ（failure・cancelled・timed_out）記録を解放して新しく配信する。実行中・成功・見つからない・GitHub に聞けない場合は従来どおり同じ実行を追う。
- テスト: `test/routes/themes-run-status.test.ts`（実行の選択と公開用の形、15 秒の記憶、PAT なし・不正 ID・GitHub の失敗、status 路の 200/400/503、失敗した実行のあとの再送信が配信される／実行中・成功・未発見・取得失敗では追う）。API の 267 本が通過。
- Worker のデプロイを伴う。

### R2-48 深さ 1 で終わる分野を減らす・重複で全体を落とさない（2026-10-24）

Diffusion Models は深さ 1（種 5・幅 8）で 21 論文のまま公開され、Score-based 系や Imagen・Palette・D3PM が入らなかった。手元で同じ分野を深さ 2（種 10・幅 12）で作ると 56 論文（+35。Imagen、Palette、D3PM、eDiff-I、T2I-Adapter、Imagic、Null-text Inversion、概念消去の系列など。応用の末端は低インパクト除去が落とした後の数）。

| 変更 | 内容 |
|---|---|
| 自動拡張の下限 | 当初は `SPARSE_NODES` を 15 → 30 にしたが、実測（run 40159291498）で Diffusion Models が 47.6 分（S2 の 429 が 123 回）かかったため取りやめ、15 に戻した。代わりに R2-49（先に出して、あとで広げる）にした |
| 重複で全体を落とさない | 同じ論文が 2 つの ID（S2 と OpenAlex）で入り、片方に辺があると `cannot remap endpoint-bound provenance` で作成全体が失敗した（Diffusion Models の深さ 2 で再現）。辺の根拠の hash は両端の ID に結び付くので付け替えられないため、統合で消える ID に付いた辺だけを落とし（`dropEdgesOfMergedNodes`、件数を警告に出す）、作成は続ける。今回は 1 ノード統合・5 辺を落として 56 論文・433 辺 |
| 実験の道具 | 「we use X as our backbone, which is built on Y」（実験の土台の説明）も `experiment_tool` の利用扱い |

深さ 2 の強い関係 7 件の読み取り: 5 件は基礎文献リスト（DDPM を引用）の規則、1 件は「conditional variant of DDIM をデコーダに使う」（Diffusion Autoencoders ← DDIM、妥当）、1 件は上の実験の道具（Multi-Concept Customization ← LDM、利用なので直した）。

### R2-49 先に出して、あとで広げる（2026-10-25）

R2-48 の最初の案（深さ 1 が 30 論文未満なら、同じ実行の中で深さ 2 に作り直す）は、実測で Diffusion Models が 47.6 分かかった（生成ジョブ 40 分の上限すれすれ）。訪問者は最初の結果を 12 分で見られるのに、拡張を待たされる形になるので、2 回に分ける。

- 最初の実行（Worker が配信）: これまでどおり深さ 1（疎なら R2-37 の自動拡張）。昇格・公開まで終わると、その結果が深さ 1 で 30 論文未満なら、`upgrade` ジョブが同じワークフローを `expand=true` で配信し直す（`GITHUB_TOKEN` の `workflow_dispatch` は新しい実行を起こす。権限は `actions: write` のみ）。
- 拡張の実行: 深さ 2・種 10・幅 12 を最初から作る（浅い 1 回目を重ねない）。公開の保護（`publishGuard`）は同じで、公開中より悪い版は置き換えない。`expand` が true の実行からはさらに配信しない（連鎖しない）。
- 画面は最初の公開で完了と見なす。拡張版は、あとからデータが入れ替わる（再読み込みで見える）。
- テスト: `test/workflows/r2-49-quick-then-upgrade.test.ts`（入力、2 つの生成の段の条件、`upgrade` の出力と条件・権限・配信内容）。ワークフロー関係 487 本通過。

実測（RLHF、run 40162620416）: 1 回目は成果物のアップロードが GitHub 側の通信タイムアウトで失敗（生成は成功、約 20 分）。再実行の 1 回目が 14 論文だったため、R2-37 の自動拡張が同じ実行の中で深さ 2 を作り、40 分の上限で打ち切られた。疎な結果の拡張が先の実行に残っていたのが原因（R2-49 は 30 論文未満を後で広げるが、15 論文未満の「疎」は実行内で広げていた）。

R2-50: `--defer-sparse-expansion` を追加し、on-demand の最初の実行に付ける。疎（15 論文未満・5 辺未満）でも公開の下限を通れば、そのまま出して、`upgrade` ジョブが後で広げる（昇格条件は 30 論文未満または 5 辺未満）。公開の下限を通らない結果（ブロック）だけは、従来どおり同じ実行の中で広げる。

#606（2026-12-02）: on-demand の最初の実行にも `--match-published` を付けた。公開中の `meta.depth` が 2 以上のテーマの再依頼は、最初から depth 2・seeds 10・width 12 で作り、捨てられていた depth-1 の前段（run 46696570974 で 63 秒、46237172207 で 73 秒）を省く。新しい分野と depth 1 で公開中のテーマは今までどおり（depth-1 を出して `upgrade` が広げる）。depth-1 の前段が publish guard を通る稀な場合も depth 2 で作る（regen と同じ）。公開の下限と publish guard は変えていない。テストは `cli.publishGuard.test.ts`（ワークフローの quick step の引数そのままで実行）と `r2-49-quick-then-upgrade.test.ts`。

### R2-51 取得結果を実行間で使い回す（2026-10-25）

Semantic Scholar の API キーは取れない。AI2 は 2024 年 9 月から、無料ドメインのメール（Gmail など）と第三者向けアプリの申請を受け付けていない（公式 X の告知）。キーなしの共有枠では、GitHub Actions の実行は毎回空のキャッシュから始まり（`cache hits 0`）、429 の待機に 30 分近くを使う。RLHF の拡張版は 2 回とも、展開 63〜65 件のうち 2〜6 件が S2 に届かず、不完全な取得として公開を拒否された（run 40168805070、40170798652）。

- 実行の前に、上流の生の取得結果（S2 の参照・被引用数・種の参照・展開、arXiv HTML、Crossref、DBLP、GitHub stars）のキャッシュを復元し、終わりに（失敗した実行でも）保存する。`actions/cache` の復元・保存を分け、鍵は `upstream-fetch-cache-v1-<run_id>-<attempt>`、復元は接頭辞で最新を拾う。
- 分類器のキャッシュ（`classifications.json`）は入れない。分類規則がコミットで変わるので、古い結果を拾う危険がある。埋め込みとモデルは既存のキャッシュのまま。
- 失敗した取得は「見つからない」として保存されない（本当の未発見だけが 14 日、参照一覧は 90 日の有効期限つき）。
- テスト: `test/workflows/r2-51-fetch-cache.test.ts`。

### R2-52 S2 に届かなかった展開を、待ってから取り直す（2026-10-25）

R2-51 の測定（RLHF の拡張版）で、キャッシュなしの 1 回目は 63〜65 件の展開のうち 2〜6 件が「S2 に届かない」（429）で失敗し、取得が不完全として公開を拒否された（30〜39 分を捨てた）。キャッシュを使った 2 回目は展開の失敗が 0 件で公開できた（28.6 分）。初めての分野ではキャッシュがないので、失敗した展開を待ってから取り直す。

- OpenAlex の参考文献が少なく S2 で補おうとして届かなかった展開だけ、45 秒、90 秒待って 2 回まで問い合わせ直す（`S2Expansion.relatedPatiently`）。待ちの合計は 1 回の作成で 8 分まで（`S2_EXPANSION_RETRY`。ジョブの 40 分の上限を守る）。S2 が「その論文はない」と答えた場合は待たない。
- 取り直す前に、その論文の参考文献一覧の失敗の記憶（実行内）を忘れさせる（`S2CitationSource.forgetListFailure`）。これがないと、記憶された失敗がそのまま返り、問い合わせが出ない。
- それでも届かなければ、従来どおり失敗した展開として記録する。完全性の判定、公開の保護、`--allow-incomplete` は変えない。
- CLI では既定でオン、`PAPERPILOT_S2_EXPANSION_RETRY=off` で止められる。ライブラリ（`buildThemeLineage`）と単体テストの既定はなし。
- テスト: `s2Expansion.test.ts`（回復する・届かないまま・待ちの合計の上限・「ない」と答えたら待たない・取り直しなし）、`r228EvidenceSources.test.ts`（既定と off）。lineage 1357、system 63 が通過。

### R2-53 / R2-54 改善ループの 1 周目（Contrastive Learning、2026-10-25）

測定: 初めての分野 Contrastive Learning を画面から依頼。最初の公開まで 19.4 分（14 論文）、拡張版が 49 分（生成 34 分）で 52 論文・249 辺・強い関係 7 に入れ替わった。展開の失敗は 0 で、取り直しは使われなかった（S2 の 429 は拡張版で 132 回）。強い関係 7 本を手で読むと、正しい 3、疑わしい 4 だった。

- **R2-53（型: 著者年の引用群に対する対比）**: 「Unlike previous works that treat all positive samples equally (Khosla et al., 2020; Zheng et al., 2021; Wang and Sun, 2022), here we propose …」は、3 本の群との対比で、Supervised Contrastive Learning 単独との対比ではない（MedCLIP ← SupCon、← Weakly Supervised CL の 2 本）。数字の引用群にあった `namedOnlyInMarkerGroup`（R2-22）の著者年版 `namedOnlyInAuthorYearGroup` を作り、対比の手がかり（`targeted` の判定）にだけ使う。構築の手がかりにも使うと、NeurIPS の正解付き集合の extends 適合率（5 本以上）が 3 本に落ちたので、対比に限った。ICLR の既存の対比 1 本（Personalized Memory ← PrefEval。正解付き集合ではすでに baseline_only 相当）も同じ型で、明示の一覧で固定した。公開中の強い関係 92 本を新旧の規則で通し直した差分は、この 3 本だけ。lineage 1358 通過。
- **R2-54（拡張版の上限）**: `generate` を `inputs.expand && 60 || 40` 分にした。拡張版は 34 分かかった。依頼を受ける最初の実行は 40 分のまま（Worker の進行中記録 50 分より短く保つ）。
- 残る疑わしい 2 本（MoCo ← Improved Baselines / Semi-Supervised CL の「original … in [6]/[17]」の番号の対応）は、番号の推定に S2 の文脈が要る型で、次の周に回す。

### R2-55 R2-53 の取り消しと、記法の型（改善ループの 2 周目、2026-10-26）

- **R2-53 は取り消した**（`namedOnlyInAuthorYearGroup` を削除）。Contrastive Learning の強い関係を S2 の引用文の全体で確かめ直すと、手で「疑わしい」としていた MoCo ← MoCo v2（`[6]` = MoCo）、MoCo ← Semi-Supervised CL（`[17]` = MoCo）、Prototypical CL ← NCL、SimCSE ← TCL（`[14]` = SimCSE）はどれも正しかった。MedCLIP の「Unlike previous works that treat all positive samples equally (Khosla; Zheng; Wang)」も、SupCon が実際に「同じクラスの全部を正例にする」手法なので、群の中の 1 本として対比は妥当で、既存の正解付き（Memento「Unlike prior agents (Zheng et al., 2025, Weng et al., 2025)」、EO-1「Unlike prior VLA models (Black et al., 2024, 2025, Driess et al., 2025)」）と同じ形。R2-53 は正解付きの対比とは `;` で区切るかどうかの偶然で食い違っただけで、規則として一貫していなかった。**教訓**: 手読みの「疑わしい」を規則にする前に、(1) 同じ形の正解付き例が既存の集合にあるか探す、(2) S2 の引用文の全体で番号の対応を確かめる。正解付き集合の失敗を「期待される変更」として例外にする前に、規則のほうを疑う。
- **R2-55（型: 記法の流用）**: 「In the remaining, we build on the notations of DPO (Rafailov et al., 2023).」（IPO ← DPO）は、DPO の記法を借りるだけで、手法の拡張ではない。`USAGE_NOUN` に `notation(s)`、`terminology` を足した（「we extend the definition of the standard supervised contrastive loss」は拡張のまま。テストで固定）。公開中の強い関係 92 本の差分は、この 1 本（IPO ← DPO、extends → baseline_only）だけ。lineage 1359 通過。
- **R2-54（拡張版の上限 60 分）**は維持。

### R2-56 数え方の対比は強い関係にしない（改善ループ 4 周目、Issue #445、2026-10-29）

RAG の強い関係 0 は取得漏れではなかった。Self-RAG・REPLUG・CRAG の Lewis et al.（RAG）への引用文を S2 から取って現行の規則に通すと、文はどれも背景か比較（「RAG methods (Lewis et al. 2020; Guu et al. 2020) augment …」、「We evaluated the standard RAG」）で、build on / extend などの手がかりの語がある文が実際に無かった。S2 の「影響大・方法論」の印（CRAG ← RAG で `intent_methodology_influential`）は取れているが、辺のデータに残っていない（Issue #444 の前提）。

LoRA → DyLoRA の対比「We count all the trainable parameters including classifier, unlike LoRA paper (Hu et al., 2021a) which they count only LoRA specific parameters.」は、パラメータの数え方（評価の約束事）の対比で、手法の対比ではない。`MEASUREMENT_CONTRAST`（「we count / report / measure / compute … parameters / FLOPs / memory / latency / throughput」を含む対比の文）を比較（`compares_with`）にした。対照に、手法の対比（VeRA ← LoRA「Unlike Hu et al. (2022), who used an additional hyperparameter α …」）は対比のまま（テストで固定）。公開中の強い関係 93 本の差分は DyLoRA ← LoRA の 1 本だけ（contrasts → baseline_only）。lineage 1361、system 63 が通過。

### R2-57 S2 の「影響大かつ方法論」の印を表示に使う（Issue #444、オーナー判断: 選択肢 1、2026-10-29）

Chain-of-Thought Prompting は主要な論文がそろっているのに、強い関係が 2 本（辺 222 本中）だった。S2 の引用文で調べると、Self-Consistency ← CoT のように S2 が「影響大・方法論」と判定していても、文は比較・背景だけで、手がかりの語（D5）が無いために引用のみになる。RAG の強い関係 0 も同じ原因（#445）。この判定の印を、表示だけに使う。

- **データ**: `isInfluential === true` かつ意図に `methodology` を含む組に、辺の `s2_signal: "influential_methodology"` を付ける（`influentialMethodology`、`deriveS2Relation` の出口。`DerivedEdge.s2Signal`）。最後の関係が `baseline_only` の辺にだけ書き出す（`makeEdge`。強い関係には付けない）。辺のスキーマは追加の項目を許すので、`lineage-artifact` の検証は変わらない。
- **画面**: 印のある辺は、線をやや太く（確信度に依らず 3）濃く（不透明度 0.95）描き、ツールチップ・根拠パネル（「S2 の印」の行）・矢印のラベルに「Semantic Scholar が影響の大きい方法論の引用と判定」と出す。読み方ガイドに「関係の種類や強い関係の数は変わりません」と説明する。
- **変えないもの**: 関係の種類、強い関係の数、`lineage-quality` の判定、公開の基準、監査。印は追加の項目で、どの検査も読まない。
- テスト: pipeline `s2Relations.test.ts`（印が付く条件・付かない場合・強い関係には付かない）、web `s2-influential-mark.test.tsx`。lineage 1364、system 63、web 1150 通過。公開済みの分野は、作り直すまで印が付かない。

### R2-58 強い関係の正解付き集合と、適合率の回帰テスト（Issue #455）

強い関係（extends / contrasts）の正誤は、これまで引用文を読んで確かめるだけで、規則を変えたときの回帰を数字で検出できなかった。公開中の全分野の強い関係 93 本を、引用文つきで手読みし、`apps/pipeline/test/lineage/theme/fixtures/strong-edge-gold-v1.json` に置いた（2026-11-01）。

- **判定の内訳**: 正しい 72、誤り 5、判定不能 7、基礎文献の規則（引用文の証拠なし）9。引用文で確かめられた 84 本の適合率は、判定不能を除くと 72/77 = 0.935、判定不能を誤りに数えると 72/84 = 0.857。
- **見つかった誤りの型（5）**: GRPO など手法名の拡張が別の論文に結び付く（WebRL。別名表が要る既知の穴）／実験での比較（「While baselines like A-Mem … fluctuate」）／注釈の長さを変えた実験設定（「extended the length of the original CoT annotations」）／記号の流用（FlashAttention の e^P）／自己報酬型手法との対比に DAPO が結び付く。
- **規則の修正（最小）**: 「While baselines …」で始まる対比は比較にする（`RESULT_CONTRAST`。PDF の「base-lines」も）。「we extended the length / size / number of …」は拡張にしない（`QUANTITY_CHANGE`）。
- **テスト**（`strongEdgeGold.test.ts`）: 引用文を現在の規則に通し直し、(1) 誤りの辺が強い関係に戻らない、(2) 正しい辺が落ちない（引用文だけでは再現できない 16 本は `REPLAY_GAPS` に列挙）、(3) 再現された強い関係の適合率が 0.9 以上（現在 54/58 = 0.931）、を確かめる。
- **変えないもの**: 公開基準、関係の種類、公開済みデータ。新しい誤りは、集合の JSON に足してから規則を直す。
- **残る穴**: 基礎文献の規則による 9 本は引用文の証拠が無く、適合率に入っていない（#444 の判断とは別。扱いは未決定）。

### R2-59 依頼中の進み具合を実測の工程で表示する（Issue #457）

依頼から公開までは 13〜26 分で、5 分には縮められない（生成そのものは 3〜18 分、自動検査 6 分、公開 4 分が固定でかかる）。そこで、待つ時間を見える形にする。画面のバーは、時間で進む見せかけ（5 秒・30 秒・3 分で工程を進める）で、実際の工程と無関係だったため、実測に置き換えた。

- **API**: `/api/themes/status` が、実行中の run のジョブ（名前と状態だけ）から、現在の工程 `stage`（`queued` / `generate` / `check` / `publish`）を返す（`run-stage.ts`。`generate` → `promote`・`release / validate`（検査）→ `release / build…record`（公開）の順で、最初に終わっていないジョブの工程）。ジョブが取れないときは `stage: null`（画面は工程を進めない）。結果は従来どおり 15 秒キャッシュ。
- **画面**: 工程の表示は 6 段（受付・順番待ち・論文収集・自動検査・公開の準備・公開）。状況の確認は約 10 秒ごと。バーは、各工程の中で滞在時間に応じて進むが、次の工程の先頭には届かない（実際の工程が変わるまで待つ）。工程は戻らない。経過時間と「目安 15〜25 分」を表示する。
- **文言**: 「最大 50 分」を「通常 15〜25 分（初めての分野は最大 40 分）」にした。論文が少ない分野は、公開後に拡張版へ自動で入れ替わる旨も書いた。
- **変えないもの**: 公開の基準、失敗時の表示（R2-47）、dispatch の仕組み。
- **再測定（2026-12、Issue #665）**: 上の 13〜26 分は古い実測。依頼フォームは公開済みの名前には Worker が「exists」を返して生成しない（`apps/api/src/routes/themes.ts` の manifest 確認、フォームは「既に生成済です」と表示）ので、フォームから実際に走る生成はいつも「まだ公開されていない分野」になる。その実測: Semantic Segmentation（run 47628731415）は依頼から公開まで 657 秒（約 11 分。論文収集と関係の判定 508 秒〔arXiv の 15 秒間隔が大半〕・自動検査〔promote〕92 秒・公開の準備 47 秒・受付と順番待ち 約 5 秒）。キャッシュが温まった再実行は 3.4〜4.2 分。バーの各工程の目安（`STEP_SPAN.typicalMs`）を 生成 6 分・自動検査 1.5 分・公開 1 分・受付と順番待ち 5 秒にした（百分率の範囲と「次の工程の先頭には届かない・戻らない」は同じ。11 分の実行で 生成の終わりに約 47%、自動検査の終わりに約 74%、公開の終わりに約 91%）。文言は「目安: 多くの場合 8〜12 分（初めての分野の場合）」、入力欄の説明と受付メッセージも「多くの場合 8〜12 分」（取得先が混み合うと最大 40 分ほど）。経過 13 分を過ぎたら一度だけ「通常より時間がかかっています（混み合っている場合は最大 40 分ほど）。」を出す。読み上げ: 進み具合の枠全体の aria-live をやめ、1 秒ごとの経過時間は aria-hidden にし、工程の変化（`role="status"` の視覚的に隠した一文）と 13 分の注意（`role="status"`、文言は変わらないので一度だけ読まれる）だけを丁寧に知らせ、失敗は従来どおり `role="alert"`。「自動検査」の工程は、公開前の機械的な検査（形式・識別子・関係の根拠・公開の関門）であり、データだけの更新では残りの詳しい検査（型検査・全テスト）が公開後に続くことを、進み具合の下に書いた。利用者向けの文言に内部の名前が出ないことの確認に `promote`・`PUB` を加えた。
- **再測定（2026-12-31、Issue #1108）**: 文言を「多くの場合 10〜15 分」に、「通常より時間がかかっています」を出す時刻を経過 16 分にした。依頼から見えるまで、GitHub は新しい分野の最近の 2 件で 10 分 57 秒・11 分 30 秒、Cloudflare は 11 分 47 秒・13 分 7 秒・14 分 49 秒（人の待ちを除く）。訪問者にはどちらの経路かを見せないので、両方に合う幅にした。最大 40 分と、画面の打ち切り 50 分は変えない。棒の配分も 2027-01-01 に Cloudflare の実測へ合わせた（#1143）: 生成 4 分（8〜42%）・自動検査 30 秒（42〜48%）・公開 5 分（48〜98%）。上の #665 の目安と範囲は古い値。

### R2-60 家系図の線の重なりを減らす（Issue #459）

Speculative Decoding（41 論文・227 辺）の実画面で、線が重なって読めないことを確かめた。原因は 3 つ: (1) 起点の論文のカードが `bg-accent/5`（不透明度 5%）で、線が文字の上を横切る、(2) 引用のみの線 200 本以上が、本流と同じ重さで描かれる、(3) 論文をなぞっても、その論文につながる線が分からない。

- **カード**: 背景は不透明（`bg-surface-elevated`）のまま、アクセント色は薄い色を重ねて表す（`.focusCard`）。
- **線の層**（`lib/lineage/edge-style.ts`）: 引用のみ → 強い関係 → 本流の順に重ねる。引用のみは細く薄く（太さ 1、不透明度 0.28。本流の強調中は 0.18）、強い関係は 0.9。S2 の印（#444）の線は太さ 3、不透明度 0.55 を保つ。
- **なぞる／選ぶ**: その論文につながる線を不透明度 1、太さ +1 にし、ほかの引用のみの線を 0.05、強い関係を 0.2 まで薄くする。なぞった反応は即時（ポップアップの 0.7 秒の待ちとは別）。
- **変えないもの**: 関係の種類、強い関係の数、公開基準、データ。

### R2-61 家系図の上向きの線を減らす（Issue #461）

「線の出ているところは合っているか」を実画面（Speculative Decoding 227 辺）で測った。線の端は全 227 本が正しいカードに付いていた。ただし 51 本が上向き（引用される側のカードが、引用する側より下）で、その内訳は、年の不一致 10 本（論文誌の年と arXiv の年が混ざる。例: Medusa 2024 → Online Speculative Decoding 2023）と、同じ年の折り返しの行順が引用の向きと合わない約 41 本。

- **行の順**（`planYearLines`）: 同じ年の中で、関係を持つ辺（extends / contrasts / supersedes …）の引用する側を、引用される側より後の行に置く。引用のみの辺（200 本以上）は制約にしない（年全体が 1 列につながり、木の高さが倍になるため）。循環があっても止まらない。関係のある辺で上向き・同じ行になるものは、3 分野の実測で 0。
- **線のつなぎ方**（`edgeAnchors`）: 引用する側が下なら従来どおり下端中央→上端中央。同じ行なら向かい合う側面どうし、上にあるなら上端→下端でつなぎ、カードの中を貫かない。これらは点線で描き、読み方ガイドに説明を足した。
- **変えないもの**: 関係の種類、強い関係の数、公開基準、データ。年の不一致はデータの性質（論文誌の年と arXiv の年）で、並べ替えでは直せないため、点線で示す。

### R2-62 本番レビュー 1 周目（Issue #463、オーナー指示「レビューして改善点がなくなるまで。UI/UX も」）

本番を 1440px / 390px で開いて見つけた点と、その直し。公開基準・関係の種類・データは変えない。

- **対立（contrasts）を初期状態で表示**（`DEFAULT_RELATIONS`）。強い関係の片方なのに絞り込みを開くまで見えず、LoRA・State Space Models は「強い関係 3 件」と書きながら 0 本しか描いていなかった。決定: 表示する（R2-42〜R2-58 で対比の適合率は 0.93）。
- **家系図を先に見せる**: 読み方ガイドは初期状態で閉じ、図の下に移す。図の直上に 1 行の要約（上が古い・線の色＝関係・太い線＝本流）と「読み方」ボタン。初回訪問でガイドが開き、図が約 850px 下にあった。
- **スマホで 1 枚/行・幅に合わせる**（`PHONE_BOX_WIDTH` 480px 未満、初回に一度だけ全体表示）。2 枚/行・65% では右のカードが切れていた。480px 以上は従来どおり目標ズームで折り返す。
- **曖昧なテーマ名**: 年の幅が 30 年以上（10 論文以上）の系譜に注記（`wideSpanNotice`。State Space Models は 1982–2026 で統計の状態空間モデルと Mamba が混在）。依頼フォームのヒントと例を具体的な語（Mamba）に寄せた。シード選びを ML の会場に寄せる案は保留。
- **CI**: `e2e` と `lighthouse` の `cancel-in-progress` を PR のときだけにした。`develop` への push が次の merge で取り消され、完了した結果が残らなかった。
- 小: スクロールバーを細く薄く。

### R2-63 本番レビュー 2 周目（Issue #463）

1 周目の反映を本番で確認（図が初回表示に入る: 図の上端 555px。対立 3 本が描かれる。スマホ 390px で 1 枚/行・81% で収まる）。続けて見つけた点。

- **学会カタログの題名に LaTeX がそのまま出る**（`$\\Psi$-Sampler`、`A$^2$LC`。11 学会で 350 本）。`tidyTitle` で上付き・下付き・ギリシャ文字を Unicode にし、`\\mathcal{}` 等は中身を残し、`$` を外す。カタログのカードと横断検索の結果に適用。データは変えない。
- **根拠パネルの「閉じる」が図に戻らない**（パネルは図の下にあり、閉じても線の位置へ戻らなかった）。閉じると開いた線を画面中央に戻す。文言は「閉じて図へ戻る」。
- **「根拠: 論文ごと」の意味が分からない** → 「根拠: 引用文が中心」「根拠: 引用文と定型文」。
- スマホで「論文の多い年は 1 本ずつ折り返し」と出ていた（1 枚/行では無意味）→ 2 枚以上のときだけ出す。

### R2-64 e2e WebKit の予算（Issue #466）

WebKit の e2e は 2026-10-29 以降、毎回 40 分の上限で打ち切られていた（「次の push によるキャンセル」という説明は誤りだった）。`themes.e2e.ts` が公開中の全テーマに約 15 本の操作テストを回し、WebKit は 400 辺の木で 1 本 30〜50 秒かかる（desktop-webkit の themes だけで 32 分）。操作テストは標本（監査済み全件 + 最大の未監査 + 最新の未監査）に限り、描画の smoke は全テーマで維持する。上限は 40 分のまま。WebKit の赤は conclusion と所要時間で判断する。

### R2-65 最大のカタログの TBT（Issue #469）

Lighthouse（mobile）の total-blocking-time が `/icml-2026/`（6,552 本・7 MB）で予算 600ms の境界（609〜612ms）で 2 回落ちた。手元の計測（M4、Lighthouse 同設定、3 回）: 改修前 59〜79ms → 改修後 13〜21ms（約 75% 減）。CI の実行環境は約 8 倍遅いので、600ms → 150ms 前後の見込み。

- 読み込み後の 1 つの長いタスク（JSON の解析 → zod の形の検査 → `validateCatalog` → 30 行の描画）を、`setTimeout(0)` のマクロタスク境界で分けた（`yieldToMain`）。
- 最初の描画は 12 行（`FIRST_PAINT_ROWS`）で、残り 18 行は次のタスクで出す。既存の行の出現アニメーションで二段に見えない。
- 予算（600ms）は変えない。`content-visibility: auto` は試したが長いタスクは減らなかった（JS 側が主）。

### R2-66 曖昧なテーマ名の種の範囲（Issue #473、ユーザー決定: 選択肢 2）

State Space Models の公開系譜 106 本のうち 45% が統計・制御など別分野だった。入口は調査論文の参考文献から基礎手法を選ぶ段階（since-year を意図的に受けない）で、統計系の調査論文が 1 本入ると分野ごと引き込む。

- OpenAlex の `primary_topic.subfield` を Work に加え（`ThemePaper.subfield`）、検索シード（調査論文を除く）の多数派の小分野を「種の範囲」とする（既知 3 本以上のときだけ）。
- 範囲外の調査論文は基礎手法の出典にせず、範囲外の基礎手法候補も取らない。小分野が無い論文（古いキャッシュ、S2 のみ）は除かない。分野に依存しない規則で、検索が見つけた側に従う。
- `meta.seed_scope`（多数派、除いた調査論文、除いた候補数）を書き、除いたものがあればページに「分野『…』の系譜を表示し、別の分野の文献 n 件は種から外しました」と出す。
- 公開基準・関係の種類は変えない。監査済み 4 テーマは作り直さない。再測定は State Space Models の作り直しで行う。

再測定 1（run 41594446149）: 規則が一度も働かなかった（除外 0、割合は 55% のまま）。原因は、調査論文の参考文献が期限なしの関係キャッシュから来るため `subfield` を持たず、「不明＝除かない」に落ちていたこと（S2 由来の記録も同様）。対処: 規則が判定する少数（調査論文の候補と、基礎手法候補の上位 3×seeds 本）だけ `select=id,primary_topic` で小分野を補う（50 本で 1 リクエスト、失敗した塊は不明のまま）。

### R2-68 S2 に届かなかった組にも arXiv HTML（Issue #485、ユーザー承認 2026-11-04）

キーなしの S2 は 429 が多く（State Space Models の直近実行で 119 要求中 100 件）、`fetch-failed` の組は引用文を一度も読まれずに未分類になっていた。arXiv HTML の補完をこの組と `no-id` にも広げる。返すのは引用文つきの強い関係だけで、それ以外は従来の未分類（D3 の門が S2 障害時の公開を止める）。規則・公開基準は変えない。

### R2-67 1 つのテーマ名に 2 つの系統（Issue #483）

OpenAlex の小分野は論文単位では不正確（HiPPO・S4D・Mamba-2 が信号処理・制御・通信、RAG の原論文が「安全・信頼性」）なので、論文単位の除外はしない。構造で判定する: 種を 1 本外したときに切り離される塊の大きさは、公開 12 テーマ中 11 で 0〜1 本、State Space Models だけ 29 本（深層 SSM と確率的 SSM。どちらも ML 内の意味）。

- `lib/themes-families.ts` の `detectFamilies`: 種を外して 5 本以上かつ全体の 10% 以上の塊ができたら「系統」とする。橋の種は辺の多い側へ、小さな残りは最大の系統へ入れる。論文は消さない。
- ページは系統の切り替え（既定は最大の系統、`?fam=0` ですべて、`?node=` の論文がある系統を優先）。パイプラインと公開データは変更なし。

### R2-69 S2 の回路遮断（Issue #487）

キーなしの S2 は混む日に 6 回とも 429 で諦める要求が続き（RAG の拡張で 17 件、鍵なしでは 1 件 122 秒以上。鍵ありの 429 は #570 で約 1 分）、拡張版が 60 分で打ち切られた。3 回続けて諦めたら 10 分間は要求を即座に失敗させる（`S2_BREAKER_GIVE_UPS`、`S2_BREAKER_COOLDOWN_MS`）。その組は `fetch-failed` として R2-68 の arXiv HTML に回り、手がかりがなければ未分類のまま（D3 の門は従来どおり）。冷却後は 1 件だけ試し、また諦めればすぐ遮断。拡張の意図的な再試行（R2-52）は `probeBreaker()` で遮断中も 1 件通す。要約行に `breaker trips= refused=` を出す。

### R2-70 改題された学会版を preprint にまとめる代替規則（Issue #498）

RAG で GNN-RAG の arXiv 版（2024、W4399253046）と ACL Findings 版（2025、W4412888160、題名に「Efficient … on Knowledge Graphs」が加わった）が別ノードになった。共通の安定 ID は S2・Crossref・OpenAlex・DBLP のどれにもない（#498）。題名だけで同一とみなすのは絶対ルール 17 で禁止なので、明示した代替規則 `versioned-title-v1` を `TitleIdentity` に足す。条件は全部: コロンより前の名前が正規化して一致（3 文字以上、「Position」「Survey」などの定型句は除く）、コロンより後の語で短い方が長い方にすべて含まれる（改題は語を足す。続編やサーベイは語が変わる）、筆頭著者の姓が一致し、著者の姓の集合で小さい方（2 人以上）が大きい方に含まれる、年が両方わかり差が 1 以内、arXiv id を持つのが片方だけ、arXiv 以外の DOI が両方にあって異なるなら別の論文（雑誌の拡張版）。候補が 2 つ以上なら何もまとめない。この規則は BFS の候補の取り込み（`canonicalise`）だけで使い、そこでまとめた組はすべて記録する（`resolve()` は題名一致だけのまま）。まとめた組は `meta.version_merges`（規則名と両方の ID・題名）に残す。公開中の 12 テーマで数えると該当は GNN-RAG の 1 組だけ（目視で正）。条件を緩めると Vision Mamba の手法論文と同名のサーベイ（著者が別）が入るので、著者の包含は外さない。

追記（#637、2026-12-06、オーナーの「推奨で進めて」2026-12-05 により案 (iii)）: Prompt Tuning で P-Tuning v2 の arXiv 版（2021）と ACL 版「P-Tuning: …」（2022）が別ノードになった。原因は 2 つで、コロン前の名前の版番号（`v2`）と「姓, 名」形式の著者（`Fu, Yicheng`）。姓は #638 の共通関数（`@paperpilot/core/author-name`）で読み、名前は末尾の `v<数字>` だけを外して比べる（`2`・`360` のような数字だけの語は別の著作を指すので外さない）。版番号は「落とす」ことだけを認め、両方に違う版番号がある組（v2 と v3）と、版番号付きの側が版番号なしの側より後の年の組（続編）はまとめない。規則名は `versioned-title-v1` のまま。公開 14 テーマの再生でまとまるのは GNN-RAG（従来どおり）と P-Tuning v2 の 2 組だけ、監査済み 4 テーマは 0 組。Swin Transformer V2・Mip-NeRF 360・DefMamba/VMamba・Palette/Imagen はまとめない（テストで固定）。公開ファイルは作り直したテーマでだけ変わる（prompt-tuning は作り直すと 69 → 68 ノード、作り直すかはオーナー判断）。

### R2-71 手がかりの語が同じ系統の別の名前にかかる誤り（Issue #505、オーナー決定 2026-11-12: 案 1・案 2 の両方）

Neural Radiance Fields の強い関係 23 件のうち 4 件が誤りだった（#505）。型は「手がかりの語（extension of / extends / variant of）の対象が、引用先と同じ系統の別の名前か、引用元自身のモデル」。規則を次のように狭める（公開基準・関係の種類は変えない）。

- 案 1 (a): ハイフンの直後では別名に一致させない（`citedTarget.ts` の `mentions`・`citationUnits`）。「mip-NeRF」は NeRF ではない。
- 案 1 (b): 題名の前半の 2 語目が機能語（in・of・for・the など）のときは、最初の語を単独の別名にしない（「NeRF in the Wild」の「NeRF」は系統名）。承認案からの変更: 単独の別名は外すが、「NeRF works」「NeRF-based methods」のような「系統名＋複数の名詞」だけは別名として残す（`familyGroupAliases`）。案 1 (b) をそのまま入れると、正しい群の対比 NeRF-W → MVSNeRF（"Unlike previous NeRF works [34, 31, 27] …"）が落ちるため。旧規則の「nerf」はこの句にも一致していたので、狭める方向の変更にとどまる。
- 案 1 (c): 「(a …)」「(an …)」の同格の括弧の中の名前は、手がかりの対象として数えない（`maskAppositives`。`citationUnits` と `cueTargetsCited` の名前の照合）。
- 案 2 (a): 「variant / version / extension … of our (own) model / method …」の目的語は引用元自身（`cueGovernor` が `self` を返す）。
- 案 2 (b): `EXPERIMENT_TOOL` に「we choose / select / pick X … as the / our (…) backbone / base model」を足す（使っている道具であって土台ではない）。

狭めた名前が新しい強い関係を生まないための仕組み: 名前が「見つからない」ことで判定が通る経路（参照番号の推定、引用元自身の名前を外す判定、`cueTargetsCited` の名前なしの代替判定）は、#505 以前の名前（単独の系統名、ハイフン直後も一致）を `CitedIdentity.looseAliases` として使い続ける。独立レビュー 1 回目で、別名を外すと参照番号が別の論文に移る例（"NeRF [12] …" が票を失い [27] に移って extends になる）と、引用元の題名の系統名が自分の名前として数えられて contrasts になる例が見つかったため（どちらも回帰テストで固定）。さらに組の単位の防護を置く: 1 文を狭めた結果、組の判定が別の経路（対比が外れて要旨の build が開く、scope-build の上書きを止めていた対比が消える）で強い関係になりうる（独立レビュー 2 回目）。`classifyApiRelationV3` は今の規則の答えが強い関係（extends / contrasts）のとき、#505 以前の規則（`withPre505Rules`: 別名・ハイフン・同格の括弧・自分のモデル・backbone の選択をすべて元に戻す）で分類し直し、その答え（関係・規則名・引用文）をそのまま返す。#505 の変更は強い関係を取り除くことしかできない。引用元自身の名前（`mentionsAny`）はハイフンの直後でも一致させる（"Full-DFNet"）。

確かめたこと: `relationR242.test.ts` の #505 の 4 件（#514 で `it.fails` にしていたもの）が通常のテストとして通り、MVSNeRF の contrasts を固定するテストと、上の 2 例が強い関係にならないテストを足した。`test/lineage` は 106 ファイル 1,413 件成功（既知の誤り 1 件は従来どおり）。組の防護を外すと失敗するテスト 2 件（要旨の build、scope-build）と、#505 以前の別名の並び順（参照番号の票が同数のとき先に入った番号が勝つため、順番まで旧版と一致させる。独立レビュー 3 回目の指摘）を固定するテストを含む。S2 の組のキャッシュ（引用文・意図・influential をすべて渡す）で、引用元と引用先がともに公開中の学会系譜のノードである 3,601 組を変更前後で分類し、v1 の関係が変わった組は 0 件（内部の規則名が変わった 3 組はすべて baseline_only のまま）。公開中の全系譜の辺のうち引用文か要旨が rationale に残る 4,340 件を変更前後の規則で 1 文ずつ再生し、変わったのは誤りの 4 件だけ（すべて extends → baseline_only、NeRF）。強い関係 126 件でも同じ 4 件。監査済み 4 テーマ（flash-attention・graph-neural-network・mixture-of-experts・vision-transformer）の変化は 0 件。NeRF の作り直しは別の作業（オーナー承認済み、#506 の重複の解消も同時に反映）。

旧い規則（pre-#505）を照合用に並べて残す: 新しい規則の答えが強い関係（extends / contrasts）のときは、旧い規則の答え（関係・規則名・引用文のすべて）を返す。強い関係は増えず、強い関係の根拠の文もこれまでと同じになる（下流の quotable・namedInWords は狭めた名前で判定するので、厳しくなる向きにしか変わらない＝強い関係を外すことはあっても足さない）。`pre505` はモジュール全体の切り替えなので、`classifyV3Rules` が同期処理である間だけ安全。今後規則を狭めるときは、両方のモードでの動きを決める。照合用の旧い規則を外す条件: 公開中の全組を再生して、新しい規則が強い関係を返す組のうち、旧い規則の答えと関係・規則名・引用文のどれかが違う組が 0 件になったとき（それまでは安全装置として残す）。評価専用の RULESETS v1/v2 は狭めた名前を使うので、その評価値は #505 の前と少しずれることがある（本番には影響しない）。


### R2-72（#586）強い関係の誤りの型を 3 つ狭める

公開中の Prompt Tuning の強い関係 8 本を引用文で読むと、妥当 4・誤り 4（精度 50%）だった。誤りは次の 4 型で、うち 3 型を規則で狭めた（`classifySentence`）。

1. 「a variant of the T5 … model (Raffel; Lester)」: 著者・年の群引用（2 件以上）にだけ名前が出て、変種の相手が別の名前付きモデルのときは `uses_resource`（`namedOnlyInAuthorYearGroup` と `VARIANT_OF_NAMED_MODEL`）。
2. 「While we confirm X's finding …」: 同意。`compares_with`（対象なし）にする（`CONFIRM_WHILE`）。
3. 「9 prompt layers … all 12 layers」: 同じ単位の設定値が 2 つ以上違う数で出る対比は、設定の比較（`comparesSettingValues`）。
4. 「unlike direct models … (Zhao; Perez; Lu)」: 正しい例（金データ #23・#43・#49）と同じ形で、構文では分けられない。既知の穴（#94）。

どれも「より厳しくなる」方向だけの変更で、公開の基準は変えない。再生: 公開済み 86 本のうち変わるのは Prompt Tuning の誤り 3 本だけ、金データの正しい辺は 1 本も落ちない。

受け入れた再現率の損失（より厳しい方向のみ）: 「Unlike Lester et al. (2021), who tune 100 tokens, we tune only 5 tokens …」のように、同じ単位の数が 2 つ出る本物の手法の対比や、「While we replicate the setup of X, our method instead …」も strong にならない。S2 の文の合字（「ﬁ」）は `foldText` で畳んでから照合する（公開済みの Sanh の文は合字入りで、畳まないと規則が当たらなかった）。

### R2-73（#588）独立な再読で見つかった誤りの型 2・3・4・6 を狭める

公開中の強い関係（引用文つき 83 本）の独立な再読（引用文だけで判定）は精度 0.71 だった。型 1（弱い手がかりの古い生成分）はユーザー判断のため扱わない。型 2〜6 を型ごとに見て、次のように狭めた（`classify/apiRelations.ts::classifySentence`。強い関係を減らす向きだけ、公開の基準は変えない）。

- 型 2（既存の変種を述べる「variant / extended」）: 文の強い手がかりがすべて記述的なときは `uses_resource`（`descriptiveBuildCues`）。(a)「we show / compare / evaluate / consider / report … a/the … variant of X」（直前に modified・adapted・new・our など自分の変更を示す語がない）、(b)「the extended S6 layer used by Mamba」（冠詞＋extended＋名詞＋used/introduced by/in）。
- 型 3（設定・データ量・可視化の対比）: 対比の手がかりがあっても `compares_with`（対象なし）。「differs from / unlike … X's (tuned) setting」（`SETTING_CONTRAST`）、「our method requires more / additional …」（`DATA_REQUIREMENT`）、「unlike X that visualizes …」（`VISUAL_CONTRAST`）。「et al.」の句点で切れないよう畳んでから照合する。
- 型 4（対比の相手が第三者の群）: 対比の句（手がかりから最初の読点まで）が被引用論文を指さず、一人称の主節が「leverage / adopt / use … introduced in / proposed by <被引用論文>」なら、対象のある対比にしない（`contrastAimedElsewhere`）。
- 型 6（「Xs and similar methods の一般化」）: 「a generalization of … and similar / related / other methods」の句を除いても強い手がかりが被引用論文にかからないときは `uses_resource`（`CLASS_GENERALIZATION`）。

直さなかったもの（構文の問題ではなく、人の監査と既存の決定に反するため）:

- 型 5（Shazeer ← Eigen の「While Eigen et al. (2013) uses …, our convolutional application of the MoE …」が extends）: R2-31 がこの組のために入れた規則で、監査済みの Mixture-of-Experts と R2-22/R2-23 の手作業ラベルが extends を正しいとしている（論文本文に「Our work builds on this use of MoEs」）。直すと監査済みのラベルと矛盾するので、再監査するかどうかはユーザー判断。
- 型 2 のうち監査済み Graph Neural Network の 2 本: DiffPool ← GraphSAGE の「We use the “mean” variant of GRAPHSAGE [16]」は R2-21 が意図して build 手がかりにした文、VGAE ← GCN の「a non-probabilistic variant of the VGAE model」（自分のモデルの変種）は手作業ラベルが正しい。どちらも同じ理由で手を付けない（試しに直すと R2-21・R2-22・R2-23・R2-24・R2-38・R2-40 の監査済みの固定値が崩れた）。

再生: 公開中の全系譜の強い関係 135 本（引用文 125 本＋文なし 10 本）を新旧の規則で 1 文ずつ再生し、変わったのは 7 本だけ（すべて strong → baseline_only）: NeRF の 3 本（4D Facial Avatar・Nerfies・NeuRAD）、Prompt Tuning の P-Tuning v2、State Space Models の 3 本（Illusion of State・VmambaIR・HiPPO）。再読でどれも誤り（NeuRAD は不明）。（公開への反映、2026-11-30 時点: NeRF 3/3 は run 46256719491、Prompt Tuning 1/1 は run 46281321762 で反映済み。State Space Models の 3 本は、作り直すと古典統計の系統が抜けて promote のテストで止まったため未反映（run 46272218565、#588 でユーザー判断待ち）。）監査済み 4 テーマ（flash-attention・graph-neural-network・mixture-of-experts・vision-transformer）の変化は 0 本。

金データ（`strong-edge-gold-v1.json`）に 13 本を追加（id 100〜112: 誤り 6・不明 1・壊してはいけない正しい例 6）。現行規則での再生は 62/67 = 0.925（変更前の規則だと 62/74 = 0.838）。新しい既知の穴はない。

受け入れた再現率の損失（より厳しい方向のみ）: 「we compare a … variant of X」のように、比べる対象として出した変種を実際に自分も土台にしている文、「While X works from RGB alone, our method requires additional depth input」のように入力の違いを述べる本物の対比、「In contrast to A, our method adopts the module introduced in X」で X との違いも述べている文は strong にならない。

受け入れた再現率の損失（#588 のレビューで追加）: 「visualize」を含む「Unlike X, which visualizes only RGB, our method predicts semantics」のような、可視化の語を含む本物の手法の対比や、「Unlike X's setup, which samples rays uniformly, we propose importance sampling」のような、setup の語を含む対比も strong にならない。データ要件は、data / supervision / annotation / label / view / image / sample / example / input の名詞に限る。

### R2-75（#594、D9:A）話題外の指標の置き換えと、手で付ける「隣接分野」の印

オーナー判断 D9:A（2026-12-04、#443 の判断表）に基づく。公開されるノード・辺・公開の基準は変えない。

- **指標の置き換え**: #560 の合格線の項目 9「題名に prompt を含まないノードの数 ≤ 10」は、**「読んで判定した話題外の本数（型別）」** に置き換えた。題名の語では話題外を測れない（12/03 の読み直しでは、話題外 9 本のうち 7 本が題名に prompt を含んでいた）
  - **基準値（Prompt Tuning、2026-12-03、69 ノードの版 = run 46932667500）: 話題外 9/69**。型別: A 指示チューニング 2（FLAN、T0）、B 文脈内学習・プロンプト設計・較正 6（Prompt Programming、Fantastically Ordered Prompts、Least-to-Most、PromptAgent、Attention Prompting on Image、A Prompt Pattern Catalog）、その他 1（Fine-Tuning Pretrained LMs: Weight Initializations…）。不明 1（CPM-2）。合格線は「前回の基準値より増えない（型別）」
- **(c) 手で付ける「隣接分野」の印**（`data/config/theme_adjacent_nodes.json`）
  - テーマごとに、人が読んで隣接分野と判定したノードを id・題名・型（`instruction_tuning` / `icl_prompt_design` / `other`）で並べる。最初の中身は上の 9 本（#640 の重複統合後の 68 ノードの版でも 9 本とも同じ id・題名で残っていることを確かめた）
  - サイトが読み込み時に、バイトの sha256 を確かめて厳密に解析した後で、ノードに `field_note: "adjacent"` を足す（`apps/web/lib/themes-adjacent.ts`、`fetchThemeArtifact`）。**公開の `lineage.json` のバイト・監査の sha256・品質表は変わらない**。生成・promote・publish は何も読まない
  - id と題名の両方が一致したときだけ印を付ける（知らない id、作り直しで題名が変わったノードには付かない）。監査済み 4 テーマには付けない
  - 表示: カードに「隣接」の印（`role="img"`、名前「隣接分野（指示チューニング）: 人が読んで、このテーマの手法そのものではなく隣の分野の論文と判定」）、カードのボタンの名前にも「・隣接分野の論文」を足す。「この図の読み方」の「カードの印」に説明を 1 行（印のあるテーマだけ）。サイトに英語版は無いので日本語だけ
  - スキーマ `lineage-artifact-v1` のノードに任意の `field_note`（`enum: ["adjacent"]`）を足し、契約の検査（`contract/v1.ts` の `node_field_note`）と web の厳密な解析を同じにした。公開ファイルは今この項目を持たない
- (a)（baseline_only だけの境界ノードの剪定）・(b)（分野ごとの否定語）は、今回の 69 本の判定を評価セットにして精度 0.9 以上が出るまで入れない

### R2-73b（#588、D8:A）型 5 を規則で狭める・SSM の 2 系統テストを合成データにする

オーナー判断 D8:A（2026-12-04、#443 の判断表）に基づく。型 1（古い MoE・ViT の 8 本）は今回も扱わない。

- **型 5（「While X …, our <application> of …」→ extends、R2-31）を狭めた**（`classify/apiRelations.ts::scopeSharesObject`）
  - 規則: R2-31 の昇格（範囲の対比を継承に読み替える）は、「our ＋ application / use / … of ＋目的語」の目的語の最初の 3 つの内容語のどれかが、while の節の語と同じ語幹（複数形の s/es を除く）のときだけにする。Shazeer ← Eigen（「uses two stacked MoEs … our convolutional application of the MoE」）は同じものを自分の形で使う文なので extends のまま。「While X uses sinusoidal position encodings, our use of rotary embeddings …」のように別のものを述べる文は継承ではない
  - 厳しくする向きだけ: 目的語が共有されないときは、対比（contrasts）にも戻さず、対象のない比較（`compares_with`・`phrase_compare`、強い関係でない）にする。要旨からの読み直しもしない（旧規則で昇格していた組は要旨を見ていなかったので同じ）。強い関係は「強くない」へ変わるだけで、新しく強くなる組はない
  - 型 5 として再読で挙がった公開中の 1 本は、監査済み Mixture-of-Experts の Shazeer ← Eigen そのものだった。金データ（id 68）・R2-22/R2-23 の手作業ラベル・監査は extends を正しいとしており、オーナー判断で監査済み 4 テーマは動かさないので、この 1 本は変えない形に狭めた。今回の規則は同じ形の誤りが今後のテーマで出ることを防ぐもの
  - 再生（`replay_strong_edges`、公開中の全系譜の強い関係 129 本を新旧の規則で 1 文ずつ）: 変わったのは **0 本**。出力 JSON は新旧でバイト一致（監査済み 4 テーマを含む）。`data/state/lineage-cache` の全引用文（474 ファイル）でこの形（While/Whereas ＋ our <application> of）に当たる文は Shazeer ← Eigen の 1 文だけだった
  - 金データに合成の難しい例を 3 本追加（id 113〜115、theme `synthetic-588`、公開データではない）: 誤り 2（別の目的語）、壊してはいけない正しい例 1（同じ目的語の mT5 ← T5 型）。現行規則での再生は 63/68 = 0.926（旧規則では誤り 2 本が強い関係に戻り、テストが落ちる）
  - テスト: `scopeObjectR588.test.ts`（新規）、`scopeContrastR231.test.ts`（変更なし、全件通過）
- **SSM の 2 系統テストを合成データにした**（#483・#521 U8）
  - `apps/web/test/themes/lineage-families.test.ts` の「State Space Models を 2 系統に分ける」と `family-notices.test.tsx` の 4 件は、公開中の `state-space-models/lineage.json` を読まず、合成の 2 系統の系譜（`test/themes/fixtures/ssmTwoFamilies.ts`: 深層学習の 31 本と古典統計の 15 本が 1 本の seed だけでつながる。seed_scope の注記・広い年の幅の注記つき）で同じことを確かめる。作り直しで古典統計の系統が抜けても promote の `pnpm -r test` は止まらない
  - 単一の意味のテーマで 2 系統が出ないことの確認は、公開データの全テーマで続ける（SSM は除外のまま）
- **公開内容**: このマージでは変わらない。SSM の作り直しは別に行う（#588）

### R2-73c（#663・#588、D8:A）評価結果の報告の仕方の違いを対比として読まない

オーナー判断 D8:A（#588）に基づく。強い関係を「強くない」へ変えるだけで、新しく強くなる組はない。公開の基準は変えない。

- **誤り**: State Space Models の BlackMamba ← Mamba が contrasts（強い関係）になっていた。引用文は「* We use the non-normalized HellaSwag evaluation results in this paper, which differs from those in [9]」で、違うのは評価結果の数値の報告の仕方（正規化しない HellaSwag の値を使う）であり、Mamba の手法との対比ではない。
- **規則**（`classify/apiRelations.ts::REPORTING_CONTRAST`、型 3 の `SETTING_CONTRAST` などと同じ場所）: 対比の手がかりがあっても、次のどちらかに当たる文は `compares_with`（`phrase_compare`、対象なし、強い関係でない）にする。手法の対比を巻き込まないよう狭く取る（#664 の Opus レビュー）。
  - (a) 結果・数値の名詞（results / numbers / accuracy / values。scores・metrics 単独は対象外）… differ(s) / different from those / the ones / the results（numbers / values）に続けて「reported in / by」か「in [n]」
  - (b)「differ(s) / different from X in how (the) results / numbers are reported / evaluated / measured」（computed / calculated は対象外）、または「… because of / due to the evaluation / reporting protocol / convention」（「in the evaluation setup」だけでは当てない）
  - 当てない（強い関係のまま。`reportingContrastR588.test.ts` で固定）: 「Our method differs from FlashAttention [9] in how the scores are computed」「Our model differs from [9] in how scores are computed and normalized」「Our approach differs from [9] in how the results are computed: we recompute the softmax …」「Our attention scores differ from those in [9] in that …」「Our learned metric differs from those in [9] …」「Our ranking scores differ from the ones in [9] since we learn them …」「Our method differs from [9] in the evaluation setup, using a novel IO-aware algorithm」。最初の版（広い規則）はこの 7 文をすべて強くない関係にしていた。
- **再生**（`replay_strong_edges`、公開中の全系譜の強い関係 132 本を新旧の規則で 1 文ずつ）: 変わったのは **BlackMamba ← Mamba の 1 本だけ**（contrasts → baseline_only）。監査済み 4 テーマ（24 本）は新旧で同一。公開中の引用文で「differ(s) / different from」を含む強い関係 6 本のうち、手法の対比 5 本（FastNeRF ← NeRF、REAR ← The Power of Noise、SoRA ← AdaLoRA、TCL ← SimCSE、NCL ← PCL）は変わらない（NCL ← PCL は新旧とも再生では baseline_only）。BlackMamba ← Mamba は S2 の引用文 10 本をすべて渡した判定でも baseline_only になる。
- **再現率の損失**: `data/state/lineage-cache` の全文字列 91,568 本（狭めた後に数え直した重複なしの全文字列値 203,565 本でも同じ）のうちこの規則に当たるのは BlackMamba の 1 文だけ。狭めた規則でも再生の結果は広い規則と同一（変わるのは BlackMamba の 1 本だけ）。受け入れた損失（より厳しい方向のみ）: 「Our results differ from those reported in X because our method …」のように、報告された数値の違いを手法の違いで説明する本物の対比は strong にならない。逆に、scores / metrics や「計算の仕方（computed）」の違いを述べるだけで実は報告の違いである文（「our scores differ from those in [9] because we report …」など）は対比のまま残る（取りこぼしを受け入れる）。
- 金データ（`strong-edge-gold-v1.json`）に 3 本を追加（id 116〜118: 誤り 1 = BlackMamba、壊してはいけない正しい例 2 = FastNeRF・REAR）。現行規則での再生は 65/70 = 0.929（旧規則では 65/71 = 0.915、誤りの 1 本が強い関係に残りテストが落ちる）。テスト: `reportingContrastR588.test.ts`（新規、15 件: 報告の違い 3・公開中の手法の対比 5・広い規則が巻き込んでいた手法の対比 7）。
- **公開内容**: このマージでは変わらない。State Space Models の作り直しは別に行う（#588）。

### R2-73d（#710）学習スケジュール・ハイパーパラメータの違いを対比として読まない

#586 型 3・#588 型 3（`SETTING_CONTRAST`）と同じ種類の誤りで、文の形が違うため抜けていたもの。強い関係を「強くない」へ変えるだけで、新しく強くなる組・強さが上がる組はない。公開の基準は変えない。

- **誤り**（Knowledge Distillation の精度読み、強い関係 17 本中）: Born Again Neural Networks ← Sequence-Level Knowledge Distillation が contrasts。引用文は「5 after an epoch (this schedule slightly differs from (Kim et al., 2016), but worked better for the teacher model in our experiments).」で、違うのは学習率のスケジュールであり、手法の対比ではない。疑わしい 1 本: Knowledge Distillation with Refined Logits ← Decoupled KD（「unlike DKD, where optimal performance is achieved at α = 1 [50], RLD generally prefers larger α values」）。手法は別物だが、文が述べているのはハイパーパラメータ α の最適値の違い。
- **規則**（`classify/apiRelations.ts`、`SETTING_CONTRAST` と同じ場所）: 対比の手がかりがあっても、次のどちらかに当たり、かつ文に手法の名詞（method / approach / loss / architecture / algorithm / framework / objective / formulation / mechanism / technique / model（teacher model・student model を除く）/ network / strategy / scheme / design / paradigm）も、最適化器・スケジュール設計の手がかり（optimizer / decouple* / propos* / adapt* / anneal* / restart*、`SETTING_DESIGN_CUE_710`）も無い文は `compares_with`（`phrase_compare`、強い関係でない）にする。
  - `SETTING_SUBJECT_CONTRAST`: 限定詞（this / the / our など）＋修飾 2 語まで＋設定の名詞（schedule / learning rate / hyperparameter(s) / batch size / training・experimental・optimization setting・setup・configuration・recipe / number of epochs・steps）が主語で、短い前置詞句（in / of / for / used in / we use …）を挟んで「differs / deviates / is different from」が続く形。修飾語に設計を表す語（learnable / adaptive / dynamic / curriculum / instance-wise / predicted / proposed、または「our new」、`DESIGN_MODIFIER_710`）があれば当てない。temperature / weight decay / warm-up は設定の名詞に入れない（Opus レビュー: #710 に根拠となる文が無く、KD や最適化器のテーマではそれ自体が手法になる）。
  - `HYPERPARAM_OPTIMUM_CONTRAST`: 「unlike / in contrast to / as opposed to / different from X, where / whose / which … optimal / best … achieved / obtained / found at <記号> = <数値>」の形（最適値の位置の違い）。
  - 当てない（強い関係のまま。`settingSubjectContrastR710.test.ts` で固定）: 「Our work differs from (Yim et al., 2017) in several key ways.」（公開中の正しい対比）、「Our method differs from (Kim et al., 2016) in the training schedule: …」（設定の名詞が主語でない）、「Our schedule-free method differs from …」、「Our curriculum differs from …」、「Our training schedule differs from … because we propose a new curriculum-based distillation method」「This training setup differs from … in that we use a novel sequence-level loss」（手法の名詞あり）、「Unlike DKD [50], where the best accuracy is achieved at β = 8, our approach removes …」「Unlike DKD [50], which decouples the KD loss with a fixed α = 1, our method …」「Unlike DKD [50], our method prefers larger α values …」「Unlike DKD [50], we do not decouple …」。レビューで足した固定（同じテスト、どれも contrasts のまま）: 「Our adaptive temperature differs from Hinton et al. (2015), which uses a fixed temperature」「Our learnable temperature differs from that of (Hinton et al., 2015)」「Our temperature is different from (Hinton et al., 2015).」「The learning rate of our optimizer differs from X in that it adapts per layer」「Our weight decay differs from X, as we decouple it from the gradient update」「Our one-cycle schedule differs from X, which restarts the learning rate」「Our warm-up differs from X because it is applied to the distillation weight」、設計の修飾語（dynamic / instance-wise / predicted / curriculum / our new）、修飾 3 語（「Our teacher-guided per-sample distillation schedule differs from …」）、新しい手法の名詞 6 語。名詞を戻す・修飾の窓を 3 語に広げる・修飾語や手がかりの除外を外す・手法の名詞を減らす、のどの変更でもテストが落ちることを確かめた。
- **再生**（`replay_strong_edges`、公開中の全系譜（テーマ 16・会議 8）の強い関係 149 本を新旧の規則で 1 文ずつ）: 変わったのは **KD の 2 本だけ**（上の誤り 1・疑わしい 1、ともに contrasts → baseline_only）。監査済み 4 テーマ（flash-attention 1・graph-neural-network 4・mixture-of-experts 7・vision-transformer 12、計 24 本）は新旧で同一。
- **再現率の損失**: `data/state/lineage-cache` の全 JSON と公開中の全系譜の rationale から集めた重複なしの文字列 89,628 本のうち、2 つの規則の形に当たるのは KD の 2 文（rationale）だけ（手法名詞の除外前）。キャッシュ済みの他の引用文で落ちる対比は無い。受け入れた損失（strong を弱める方向のみ）: 設定の名詞（修飾 2 語まで、設計の修飾語なし）を主語にして手法の違いを述べるが、手法の名詞も設計の手がかりも使わない文（「Our learning rate schedule differs from X in several key ways」「Our cosine schedule differs from X, which keeps the teacher frozen」など）は strong にならない。手法の違いか設定の違いかを文だけでは決められない形で、強い関係の誤りを避ける側に倒した（精度優先）。逆に、設計の修飾語・手がかり・手法の名詞のどれかがあれば設定の違いでも strong のまま残る（例「Our dynamic batch size differs from X due to memory limits」）。これは見逃し（誤りが strong に残る）として受け入れる。「teacher/student model」は「for the/our/a/each teacher|student model」（設定がどちらのモデルに効いたかを述べる句。#710 の Born Again の文の形）のときだけ手法の名詞から外す。それ以外の「our student model is trained …」「we update the teacher model online」などは手法の名詞として扱い strong のまま残す。代わりに「Our batch size differs from X because the teacher model does not fit in memory」は strong に残る（見逃しとして受け入れる）。
- 金データ（`strong-edge-gold-v1.json`）に 3 本を追加（id 119〜121: 誤り 1 = Born Again ← Sequence-Level KD、不明 1 = RLD ← DKD、壊してはいけない正しい例 1 = Born Again ← FSP「Our work differs from (Yim et al., 2017)」）。追加前の 118 本では新旧の再生が 1 本も変わらない（65/70 = 0.929）。追加後は現行規則で 66/71 = 0.930（旧規則では 66/73 = 0.904、誤りの 1 本が強い関係に残りテストが落ちる）。正しい強い関係は 1 本も失わない。ただし id 119・120 はこの規則を作るきっかけの文そのものなので、それによる金データの改善は循環的で、規則の正しさの独立な証拠ではない。独立な証拠は (a) 追加前の 118 本で新旧の再生が 1 本も変わらないこと、(b) 規則を作るのに使っていない id 121（壊してはいけない正しい対比）が strong のまま残ること、の 2 つだけである。レビュー後に狭めた規則でも、再生（強い関係 149 本、変わるのは KD の 2 本だけ、監査済み 0 本）と金データ（118 本不変、id 119・120 は降格、id 121 は contrasts）の結果は狭める前と同一。
- **公開内容**: このマージでは変わらない。KD（unaudited）は 2026-12-11 にユーザー判断で作り直し済み（`allow_shrink` 承認。regen-themes run 48710273920 / 48715437847＝13:02 / 13:44 JST、both success）: 強い関係 17 → 14（extends 12・contrasts 2）。上の誤り・疑わしい contrasts 2 本（Born Again ← Sequence-Level KD、RLD ← DKD）は消滅し、残り 2 本（Born Again ← A Gift from KD、DisWOT ← On the Efficacy of KD）は妥当。引用文ベースの強い関係 3/3 妥当（12/11 夕 ① の精度読み。本同期で再確認）。

### R2-74 citation 詳細（データ）（#592）

辺に任意の `citation` オブジェクトを足した（データ側だけ。表示と日本語の言い方は決定 D1 待ち、正解ラベル集は次の PR）。規則の判定（`classifyS2Pair` の規則 ID）が持っていた細かい種類を、3 つの関係に潰さず残すためのもの。表示・監査用で、関係・確信度・根拠文・provenance・強い関係の数・公開の基準はどれも読まない。

- **スキーマ**（`schemas/lineage-artifact-v1.schema.json`、v1 のまま任意項目）: `function`（`builds_on` / `contrasts` / `uses_resource` / `follows_setup` / `compares` / `mentions` / `surveyed` / `s2_result` / `cited_only`）、`basis`（`sentence` / `abstract_sentence` / `arxiv_html_sentence` / `sentence_unquotable` / `s2_intent` / `reference_list` / `none`）、`rule`、`intents`（S2 の 3 値だけ）、`influential`、`quote_sha256`（文が根拠のときは必須）。`builds_on` は `extends` の辺だけ、`contrasts` は `contrasts` の辺だけ、ほかは `baseline_only` の辺だけ（if/then）。`meta.citation_detail_version` = `citation-function-v1`。値の一覧と検査は `@paperpilot/core/citation-function` に置き、パイプラインの契約検査（`contract/v1.ts`）も項目があるときだけ同じ検査をする。項目のない既存ファイルの判定は変わらない（凍結した Python の判定も不変）。
- **出す条件**（`classify/citationFunction.ts`、`theme/edges.ts::citationToWrite`）: 方法が `s2_context_rule`（arXiv HTML の強い辺を含む）、または S2 の参考文献リストによる `api_citation`（`cited_only`）のときだけ。OpenAlex / Crossref のリスト、`citation_heuristic`・`title_version`・`foundational_allowlist`・LLM の辺には出さない。最終的な関係が規則自身の対応と違えば落とす（文脈 LLM が答えた辺、`baseline_with_hint`、relation guard の格下げ）。`quote_sha256` は根拠文に書いた引用（240 字で切った後）の sha256 で、根拠文の引用と一致しなければ落とす。落とした数は build ログの `citation detail: written=… dropped=…`。
- **meta の印**: S2 の関係を使うビルドにだけ付ける（S2 なしの OpenAlex だけのビルド、たとえば Python との一致の固定値はバイト単位で同じまま）。設計案の「全ビルドに付ける」から変えた点。
- **止め方**: `PAPERPILOT_CITATION_DETAIL=off` で項目も印も出さない。
- **強い関係が変わらないことの証明**: 公開中の 14 テーマの `s2_context_rule` / `api_citation` の辺 3,612 本（強い関係 55 本を含む）を develop と本変更で再生し、`citation` を除いた辺は 1 本も違わない。`replay_strong_edges` の 135 本も同一。テスト `citationDetailR274.test.ts` が、公開中の強い関係すべてと各テーマ 40 本の普通の引用を項目あり・なしで作り、関係の集合が同じこと、ラベルを入れた公開ファイルの写しがスキーマを通ることを確かめる。`buildThemeLineage` 全体でも、項目と印を除けばあり・なしの出力は同じ。
- **ライセンス**（51 §3.3）: 新しい第三者の文は入れない。持つのは列挙値・規則 ID・S2 の intents / isInfluential（ODC-BY、表示済み）と、根拠文にすでにある 1 文のハッシュだけ。
- **公開データ**: 作り直していない。監査済み 4 テーマはバイト単位で同じ。新しいテーマ・作り直したテーマから付く。
  - 追記（2026-11-30）: Prompt Tuning が 2026-11-29T16:11Z の作り直し（regen-themes run 46281321762、#596 の修正 PR #597 の後）で項目付きになった（476 辺のうち 410 本に `citation`、`meta.citation_detail_version` = `citation-function-v1`）。他の 13 テーマはまだ付いていない。Web の `parseArtifact` は今は `citation` を読まずに捨てる（辺の他の項目は同じ、`meta` の印はそのまま通る）。

R2-74 の補足（#593 のレビュー）: 重複した辺（同じ src・dst・関係）から 1 本を選ぶ比較は、`citation` を除いた JSON で行う（`pickEdgeWinner`）。`citation` のキーは `conf` より前に並ぶので、そのままだと印の付いた辺が勝ち、公開される confidence・rationale・provenance が変わってしまう。ファイルの増え方は、Prompt Tuning（69 ノード・479 辺）で生が +101 KB、gzip で +12.5 KB（元は gzip 84 KB、約 +15%）。ほとんどが `quote_sha256` で、圧縮できない。


### R2-77（#674）分野に影響の大きい論文の取りこぼしを防ぐ

**きっかけ**（オーナー依頼 2026-12-06、品質）: 依頼生成の Semantic Segmentation（run 47628731415、34 本・138 辺、2014〜2023 年）に、FCN・DeepLab 系・PSPNet・SegNet・U-Net が無い。

**調べ方**: 公開中の 34 本の OpenAlex `referenced_works` を数え、系譜外の論文を「系譜の何本から参照されているか」で並べた。種 5 本の参照リスト（本番と同じ `fetchRelatedViaOpenalex`、参照は上位 32 本）と引用リスト（上位 16 本）からトピックゲートの母集団を作り直し（156 本。本番は S2 の要旨補完込みで 176 本）、本番の埋め込み（bge-small）で z を出した。生成ログ（`seeds: final`、`topic gate: … dropped …`、`kept 99 off-topic candidate(s) out`、`support admission off`）と突き合わせた。

**原因の表**（引用数は 2026-12-06 の OpenAlex、参照数は公開中の 34 本のうち何本が参照しているか）

| 論文 | 引用数 | 年 | 系譜に | 参照数 | 理由 |
|---|---:|---:|:-:|---:|---|
| FCN（Fully Convolutional Networks for Semantic Segmentation） | 45,265 | 2015 | 無 | 28 | 引用数の上限（種の最大 3,797 × 2 = 7,594）で落ちた。CCNet・Segmenter・Understanding Conv・FDA の参照上位にある。ゲートは通る（題名一致、z 1.57） |
| DeepLab v2（DeepLab: … Atrous Convolution, and Fully Connected CRFs） | 25,569 | 2017 | 無 | 24 | 上限。ゲートは通る（埋め込み、z 1.63） |
| Dilated Convolutions（Multi-Scale Context Aggregation…） | 10,891 | 2015 | 無 | 17 | 上限。ゲートは通る（要旨一致） |
| DeepLab v1（Semantic Image Segmentation with Deep Convolutional Nets and Fully Connected CRFs） | 5,450 | 2014 | 無 | 16 | 一度入ったが R2-35 の「種より古い埋め込みだけの論文」で落ちた（z 1.73、引用文の手がかりなし） |
| SegNet | 21,974 | 2017 | 無 | 12 | 上限。ゲートは通る（埋め込み、z 1.26） |
| DeepLab v3+（Encoder-Decoder with Atrous Separable Convolution…） | 24,787 | 2018 | 無 | 12 | 上限。ゲートは通る（埋め込み、z 1.28） |
| DeepLab v3（Rethinking Atrous Convolution…） | 13,507 | 2017 | 無 | 11 | 上限（LSeg・CCNet の参照）。ゲートは通る（埋め込み、z 1.24） |
| DPN（Semantic Image Segmentation via Deep Parsing Network） | 729 | 2015 | 無 | 12 | R2-35 の「種より古い埋め込みだけ」で落ちた（z 1.55） |
| PSPNet（Pyramid Scene Parsing Network） | 18,380 | 2017 | 無 | 20 | 上限。上限がなくてもゲートで落ちる（「scene parsing」と書き「semantic segmentation」の語が無い、z 0.03） |
| U-Net | 118,871 | 2015 | 無 | 13 | 上限。上限がなくてもゲートで落ちる（OpenAlex に要旨なし、題名は biomedical image segmentation、z 0.67〜0.79） |
| DANet（Dual Attention Network for Scene Segmentation） | 8,253 | 2019 | 無 | 10 | 上限。ゲートでも落ちる（z 0.63） |
| OCRNet（Object-Contextual Representations…） | 1,622 | 2020 | 無 | 10 | 種の候補（速度順 5 位）だが種に選ばれず、LSeg の参照（上限より下）では親 8 本の幅に入らなかったと推定（幅の切り捨てはログに出ない） |
| SegFormer | 12,291 | 2021 | 無 | 4 | 子孫の側（CCNet を引用）で上限に当たった。系譜からの参照は 4 本だけ |
| Mask2Former | 6,331 | 2022 | 無 | 0 | 子孫の側のゲート（題名が「universal image segmentation」で主題でない、z 0.69） |
| HRNet（Deep High-Resolution Representation Learning for Visual Recognition） | 6,177 | 2020 | 無 | 5 | 子孫の側のゲート（z 0.03） |
| MaskFormer、SETR、RefineNet、CRF-as-RNN、DeconvNet | — | — | 有 | — | — |
| Cityscapes | 15,785 | 2016 | 無 | 21 | データセット論文（別の PR で除外する方針、ここでは触らない） |
| ResNet / VGG / MS COCO / ImageNet | 6〜29 万 | — | 無 | 19〜20 | 上限で落ち、上限がなくてもゲートで落ちる（z −1.6〜0.25）。上限が止めたい汎用の論文 |

`--since-year 2018`（クイック生成）は種の検索にだけ効く。古典は種の候補には出ない（検索の 25 件はすべて 2018 年以降）が、種の参照として BFS は見つけている。取りこぼしの主因は **引用数の上限**（#209、`seedFilters.ts::filterOffTopicRefs`）で、#557 と同じ型（種より引用の多い中心の論文が落ちる）。上限で落ちたことはログに出ないので、ログだけでは見えなかった。

**直し方（実装）**: 上限で落ちた論文のうち、系譜そのものが「この分野の古典」と示しているものだけを戻す。交差パス（各ノードの参照リストを読む既存の処理）で系譜外の参照を数え（観測だけで、辺は今まで通り）、その後で次をすべて満たす論文を足す（`theme/influentialClassics.ts`、`bfs.ts::addInfluentialClassics`）。

- 上限が落とした論文である（引用数 > 種の最大 × 2、#557 の免除に当たらない、実装基盤の除外リストに無い）
- 系譜の 5 本以上が参照し、それが系譜の 25% 以上
- データセット・ベンチマークの論文でない（`looksLikeDataset`）
- 系譜のノードの別レコードでない（同じ題名は 1 本にまとめる）
- 今のトピックゲートが、ほかの候補と同じ規則で通す（`TopicScope.admits(p, 0, z)`、z は BFS と同じ母集団の平均・分散）

足した論文には、参照している系譜の各ノードから辺を張る（関係はほかの組と同じ判定）。その後の弱い入口・種より古い埋め込みだけ・影響の小さい葉の検査と公開の判定は、ほかのノードと同じにかかる。ログは `topic gate: admitted influential classic <id> (refs from lineage=N)`、ゲートで落ちた候補は `… kept out by the gate …`。`PAPERPILOT_INFLUENTIAL_CLASSICS=off` で止まる。CLI は既定で有効、ライブラリから呼ぶときは既定で無効。

**再生（公開中の 15 テーマ、オフライン）**: 公開中のノードの参照リストと作り直した母集団で、本番の `addInfluentialClassics` を動かした。

| テーマ | ノード | 上限 | 足される論文 |
|---|---:|---:|---|
| semantic-segmentation | 34 | 7,594 | 6 本: FCN（参照 28）、DeepLab v2（24）、Dilated Convolutions（17）、SegNet（12）、DeepLab v3+（12）、DeepLab v3（11） |
| 監査済み 4 テーマ（flash-attention・graph-neural-network・mixture-of-experts・vision-transformer） | 14〜34 | 1.3 万〜14.6 万 | 0 本 |
| ほかの 10 テーマ | 41〜83 | 868〜8.2 万 | 0 本 |

監査済み 4 テーマで上限を越える参照は、ResNet・Adam・GPT-3・BERT・LSTM・Attention Is All You Need など（参照 4〜15 本）で、すべてゲートで落ちる（MoE の「Distilling the Knowledge in a Neural Network」は参照 4 本・19% で基準の手前、余裕は 2 本）。足される 6 本はすべて意味分割の中心の手法で、話題外は 0（6/6）。ゲートのしきい値・規則は変えていないので、設計 42 の判定の精度（金データの数字）は変わらない。

**選ばなかった案**:

| 案 | 再生の結果 | 選ばなかった理由 |
|---|---|---|
| (a) 上限に関係なく、系譜からの参照が多くゲートを通る論文を足す（5 本以上・25% 以上） | SS 11 本（OCRNet・OCNet・BoxSup、R2-35 で落ちる DeepLab v1・DPN を含む）、ほかに contrastive 2・diffusion 1・RLHF 1・RAG 2、**監査済み** GNN 4・MoE 1・ViT 3 | 監査済みテーマが変わる（再監査が要る）。中身は良い（CPC、Spectral Networks、Adaptive Mixtures of Local Experts、REPLUG など）ので、再監査とあわせてオーナーの判断に回す |
| (b) の割合の下限を 0.20 にする | SS 7 本（R-CNN が加わる） | R-CNN は物体検出が主題 |
| (b) の割合の下限なし（5 本以上だけ） | SS 9 本（R-CNN・Swin・FCN の雑誌版）、RLHF に DQN（65 本中 6 本） | 汎用・別分野の論文が入る |
| (c) 分野内で最も引用の多い論文を種に入れる | — | 種が変わるとすべてのテーマの BFS が変わる。古典は今の種からすでに見つかっていて、落としているのは上限なので、上限の側で直すほうが範囲が狭い |

**残る取りこぼし**（この変更では直らない。直すならそれぞれ別の判断）: PSPNet・DANet（「scene parsing / scene segmentation」と書く。テーマの別名に足せば通るが、種の検索と埋め込みの問い合わせ文が変わる）、U-Net（OpenAlex に要旨が無く医用画像の題名）、DeepLab v1・DPN（R2-35 の「種より古い埋め込みだけ」。R2-35 は LoRA で別分野の古典を止めるために入れた規則なので緩めていない）、OCRNet（幅の切り捨て、案 (a) で入る）、SegFormer（子孫の側の上限、系譜からの参照 4 本）、Mask2Former・HRNet（子孫の側のゲート）。

**公開データ**: 作り直していない。Semantic Segmentation は次の作り直しから 6 本が入る（監査済みではないので公開の止め方は変わらない）。監査済み 4 テーマは再生で追加 0 本。作り直しで万一足されても、監査の入力が変わるので publish guard が置き換えを拒む。

**#677 のレビューを受けた追補**（Opus レビュー PASSED、指摘 6 点）:

1. **古典どうしの辺**: 最初の実装は「系譜のノード → 古典」の辺だけを張り、古典どうし（FCN → DeepLab v3・v3+、v3 → v3+）と、古典が引用する古い系譜ノード（DeconvNet → SegNet など）への辺が無かった。家系図の中心のつながりなので、古典を足した後に、足した古典を引用側として交差パスをもう一度だけ回す（`bfs.ts::addInfluentialClassics` の `crossNode`、既存の `crossNodeWalk` をそのまま使う。順は足した順で決定的）。古典が 1 本も入らないときは何もしない（成果物はパスを切ったときとバイト単位で同じ、`influentialClassicsBuildR277.test.ts` で固定）。追加の通信はログ `influential classics: admitted N paper(s) …, A edge(s) from citing nodes + B from the classics' own references (extra requests: U reference list(s) of L not cached, F failed, P pair(s) classified)` に出る。Semantic Segmentation では参照リスト 6 本（OpenAlex 6〜12 リクエスト）と、組 43 件の判定（S2 が有効なら S2 の照会）。
2. **データセット論文**: 題名にデータセットの語が無い定番のデータセット論文（Microsoft COCO、PASCAL VOC Challenge、ImageNet Large Scale Visual Recognition Challenge、ImageNet database、COCO-Stuff、Playing for Data、PASCAL-Context、CIFAR）と OpenAlex の `type = dataset` を、`influentialClassics.ts::isDatasetCandidate` で `looksLikeDataset` に加えて外す。R2-76（#672、`datasetPapers.ts::datasetPaperReason`）が develop に入ったら、この関数はそれを呼ぶように替える（別 Issue）。今回の再生ではこの追加で結果は変わらない（COCO・ImageNet はゲートでも落ちる）。
3. **大きさ**: 下の表。辺は「参照だけ」（baseline_only）がほとんどになるが、削らない。理由: 公開中の Semantic Segmentation はもともと 138 辺のうち 137 辺が baseline_only で、古典の辺だけ削る根拠がない。古典を残しているのはこの辺そのもの（弱い入口の検査の裏付け、影響の小さい葉の検査の「系譜から引用されている」）なので、「古典 1 本あたり N 本を超えたら baseline だけの辺を落とす」とすると、古典が辺なしになって刈られる。成果物の検査（スキーマ・ガード）も辺の完全さを前提にしている。ここでは費用を書くだけにする。
4. **ログ**: しきい値の 1 本手前の候補（上限で落ち、データセットでなく、系譜からの参照がちょうど 1 本足りない）を `influential classics: near-threshold candidate <id> (refs from lineage=N, need M of K)` で出す。交差パスで参照リストが読めなかった（例外、または OpenAlex の部分応答）ノードがあると、数が下限でしかないので `influential classics: reference counts incomplete: N graph node(s) …` を WARN で出す（足す判定は変えない）。S2 の ID のノード（OpenAlex に参照リストが無く S2 で辺を張るノード）はもともと数えない。
5. **テスト**: `buildThemeLineage` を通すテスト（偽の OpenAlex）で、(a) 足した古典が弱い入口・種より古い埋め込みだけ・影響の小さい葉の検査と公開の判定を通って残ること、データセット論文は同じ参照数でも入らないこと、(b) 埋め込みだけで入った 2009 年の古典は R2-35 の検査で落ちること（ほかのノードと同じ検査がかかる証拠）、(c) 古典どうし（FCN → DeepLab）と古い系譜ノード → 古典の辺ができること、(d) 古典が入らないときは成果物と通信がパスを切ったときと同じこと、を固定した。
6. **明記しておくこと**:
   - 古典の候補の判定には、深さ 1 の母集団が使う S2 の要旨補完（#644）を使わない（保守的）。OpenAlex に要旨の無い古典は題名だけで判定される（U-Net が入らない理由の一つ）。
   - 足した古典は `path: "classic"` と判定理由つきで記録されるので、`confirmWeakAdmissions` では z ≥ zHi なら強い貸し手（つながる弱い入口を裏付ける）になり、z < zHi なら自分が弱い入口として、系譜からの 5 本以上のつながりで裏付けられる。
   - **再生の忠実さ**: 最初の再生（上の表）は OpenAlex の `referenced_works` 全体を数えていて、交差パスの参照の上限（`CROSS_NODE_LIMIT` = 100、`fetchRelatedViaOpenalex` が先頭 200 件から基礎論文を優先して 100 件に切る）を掛けていなかった。今回、参照が 100 件を超えるノード（15 テーマで 65 本、SS では 3 本）だけ本番の `fetchRelatedViaOpenalex` で読み直して上限を掛けた。結果: 足される論文は同じ（SS 6 本、他 14 テーマ 0 本、監査済み 4 テーマも 0 本）。参照数は DeepLab v3+ だけ 12 → 11 に減った（ほかは同じ）。

**再生（上限 100 を掛けた、本番の `addInfluentialClassics` と古典の交差パス）**:

| テーマ | 足される論文 | 新しい辺 |
|---|---|---|
| semantic-segmentation | 6 本（FCN 28、DeepLab v2 24、Dilated Conv 17、SegNet 12、DeepLab v3 11、DeepLab v3+ 11） | 系譜 → 古典の組 103 件 + 古典の参照の組 43 件（うち古典どうし 14 件、DeconvNet → SegNet などの古い系譜ノード → 古典 28 件、別レコードの COCO-Stuff 1 件）= 146 件 |
| 監査済み 4 テーマ | 0 本 | 0 |
| ほか 10 テーマ | 0 本 | 0 |

辺の数は「組の数」。本番（LLM なし、S2 あり）は組ごとに S2 の照会が読めれば辺を張る（`classifyWithoutLlm`）ので、ほぼ組の数になる。S2 なしの再生（OpenAlex の年・引用数の推定だけ）では 79 + 35 = 114 辺。しきい値の 1 本手前のログに出た候補: SS の Non-local Neural Networks・VGG（8/9）、Prompt Tuning の Attention Is All You Need（16/17）、Speculative Decoding の OPT（10/11）、SSM の Kalman filter（18/19）、FlashAttention の BERT（4/5）。いずれも汎用の論文か別分野で、1 本足りても多くはゲートで落ちる。

**大きさ**（Semantic Segmentation の lineage.json、公開中の 34 ノード・138 辺に 6 ノードと上の辺を足した見積もり。辺は公開中の辺を型に題名と ID を差し替え、ノードは OpenAlex の書誌から作った。整形は公開ファイルと同じでバイト一致を確認済み）:

| | 生 | gzip |
|---|---:|---:|
| 今 | 245,602 B | 35,971 B |
| 系譜 → 古典の辺だけ（最初の実装、+103 辺） | 395,774 B（+150 KB、+61%） | 53,412 B（+17 KB、+48%） |
| 古典の交差パス込み（この変更、+146 辺） | 452,673 B（+207 KB、+84%） | 58,989 B（+23 KB、+64%） |

gzip の見積もりは型の辺の引用文をそのまま写しているので、実物より少し小さめに出る。生で 453 KB は公開中の最大（Neural Radiance Fields 911 KB）の半分で、大きさの検査は無い。

**#677 の 2 回目のレビュー（Opus、PASSED）を受けた追補**:

1. **データセット論文の判定を R2-76 にそろえた**（#683）: `isDatasetCandidate` = `looksLikeDataset(p)` または `datasetPaperReason({title, short_abstract: abstract, publicationType})` が理由を返す。R2-77 の局所の一覧（9 題名）と挑戦の題名の正規表現は消した。9 題名すべて（COCO、COCO-Stuff、PASCAL VOC Challenge と Retrospective、ILSVRC、ImageNet database、Playing for Data、PASCAL-Context、CIFAR）が R2-76 の規則で外れること、FCN・DeepLab v3・AlexNet（R2-76 の残す一覧）が外れないことをテストで固定した。`looksLikeDataset` は残す: 「Scene Parsing through ADE20K Dataset」は R2-76 では題名だけでは外れず（要旨があれば要旨で外れる）、要旨の無い記録でも古典としては入れないため。
2. **古典の交差パスでは arXiv HTML を読まない**: 冷えた初回の生成を短く保つため（オーナーの目標）、足した古典を引用側とする 2 回目の交差パスでは、S2 の文脈を渡すときに arXiv HTML の出所を外す（`S2RelationContext.arxivHtml = null` の写し。R2-20 の後回しの組は元の文脈に戻す）。SS ではこの 43 組は S2 の文脈で判定されるか、文脈が無ければ「参照だけ」（baseline_only）・引用のみのままになる。**このため古典自身の参照の辺は、ほかの辺より「引用のみ」（cited_only）になりやすい**。系譜のノード → 古典の組（SS 103 組）は今までどおり arXiv HTML を読む。追加の通信のログに arXiv HTML の取得数を足した: `… (extra requests: ~U reference list(s) of L not cached, F failed, P pair(s) classified, H arXiv HTML page(s) fetched; none for pairs a classic cites)`。U は近似（同じ実行の先読み・先のパスで読んだリストも数える）なので `~` を付けた。古典が入ったときだけ #668 の時間の区切り `phase: influential-classics done (…)` も出す。古典が入らないときは何も変わらない（成果物・通信・区切りのログが同じことをテストで固定）。
3. **しきい値は公開される系譜で数える**: R2-76 は古典を足した後でデータセット論文のノードを外す。外されるノード（種は除く、`datasetExclusions` と同じ判定）は、古典を引用するノードとしても、25% の分母としても数えない（`AddInfluentialClassicsOptions.datasetNodeIds`、`bfs.ts::tallyWithoutCiters`）。データセット論文のノードが無い系譜では何も変わらない。
4. **#676（S2 の先読み）とのマージ**: `build.ts` の交差パスと古典のパスは続けて並んでいるので、#676 の `closeReadAhead` の try/finally は `addCrossNodeEdges` と `addInfluentialClassics` の 2 つを包むように広げればよい（古典の交差パスも S2 の照会をする）。

**再生（上と同じ、上限 100、本番の `addInfluentialClassics`）**: 足される論文は同じ（SS 6 本、監査済み 4 テーマを含む他 14 テーマ 0 本）。SS では公開中の系譜の 5 ノード（ADE20K・SYNTHIA・COCO-Stuff・Playing for Data・PASCAL-Context）が数から外れ、分母 34 → 29（必要 9 → 8）、参照数は FCN 28 → 24、DeepLab v2 24 → 23、Dilated Conv 17 → 16（他は同じ）、系譜 → 古典の辺は 79 → 72（減った 7 本はどのみち R2-76 で消える辺）。しきい値の 1 本手前に AlexNet（7/8）が出る（R2-76 では残す手法の論文。これまでの再生ではゲートで落ちていた）。外す数を数えない再生（`DS=off`）は前回と同じ数。

### R2-78 引用の働き（`citation.function`）の精度を手で測る（#673、#592 の続き）

R2-74 で辺に付いた引用の働きを Web の線の描き分けに使う前に、働きごとの精度を測った。方針（承認済み）: 測った精度が 0.85 以上の働きはそのまま出す、0.65〜0.85 は控えめに出す（弱い言い方・破線）、0.65 未満は出さない（今の灰色の「引用」のまま）。この項目は測定だけで、表示は変えない。

**判定基準（ルーブリック）**。引用文 1 文と 2 本の題名だけを読み、規則とは独立に判定する。正しい = その働きが文から読める。誤り = 文が別の働きをはっきり述べている（または働きを否定している）。不明 = 文が引用先について述べているか分からない（番号の参照が別の論文かもしれない、文が途中で切れている、引用先を指していない）か、2 つの働きの境目。

| 働き | 正しいと判定する条件 |
| --- | --- |
| `mentions` | 背景・関連研究として触れるだけで、引用元の研究との関係（利用・踏襲・比較・違い・発展）を述べていない |
| `cited_only` | 参考文献リストにあるだけで、引用文がない（文がないので今回は測っていない） |
| `compares` | 引用元が自分の結果・手法を引用先と比べる（比較の基準線、表の行、上回る・劣る） |
| `contrasts` | 引用先との違い・引用先の限界を述べる（unlike / in contrast / differs from） |
| `builds_on` | 引用先を拡張・改良・一般化する、土台にする |
| `uses_resource` | 引用先のデータセット・コード・モデル・重み、または手法の部品をそのまま使う |
| `follows_setup` | 引用先の実験設定・評価の手順・データの分け方・学習の設定（ハイパーパラメータ・スケジュール）にならう |
| `surveyed` | 引用元がサーベイ・概説で、引用先をその中で扱う |
| `s2_result` | Semantic Scholar の intent `result`。引用元が自分の結果を引用先の結果と比べる |

**標本**。`citation` が付いているのは 4 テーマだけ（semantic-segmentation・prompt-tuning・neural-radiance-fields・state-space-models。chain-of-thought-prompting・speculative-decoding・retrieval-augmented-generation はまだ付いていない）。そのうち根拠文に引用文（`引用文: "…"` / `要旨: "…"`）がある 776 本（すべて `quote_sha256` が引用と一致）から、働きごとに最大 30 本（少ない働きは全部）を、テーマを順に回して、`sha256("citation-function-gold-v1|テーマ|src|dst")` の順に選んだ。計 201 本。判定者は 1 人（Opus による精読）。

**結果**（不明は正しくない側に数える。下限は Wilson 95%）:

| 働き | 母数 | n | 正しい | 誤り | 不明 | 精度 | 下限 | 不明を除く精度 | 推奨 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `surveyed` | 43 | 30 | 30 | 0 | 0 | 1.000 | 0.886 | 1.000 | 出す |
| `builds_on` | 20 | 20 | 19 | 0 | 1 | 0.950 | 0.764 | 1.000 | 出す |
| `contrasts` | 15 | 15 | 14 | 1 | 0 | 0.933 | 0.702 | 0.933 | 出す |
| `compares` | 184 | 30 | 20 | 9 | 1 | 0.667 | 0.488 | 0.690 | 控えめに出す（境目） |
| `follows_setup` | 34 | 30 | 18 | 8 | 4 | 0.600 | 0.423 | 0.692 | 出さない |
| `mentions` | 421 | 30 | 17 | 9 | 4 | 0.567 | 0.392 | 0.654 | 出さない（「引用」のまま） |
| `uses_resource` | 43 | 30 | 16 | 10 | 4 | 0.533 | 0.361 | 0.615 | 出さない |
| `s2_result` | 16 | 16 | 4 | 10 | 2 | 0.250 | 0.102 | 0.286 | 出さない |
| `cited_only` | — | 0 | — | — | — | — | — | — | 測っていない（文がない） |

**誤りの型**（直すときは型ごとに）:

- `mentions`: 誤りはすべて「もっと強い関係を見落とした」側（手法・データを使う 4、設定にならう 1、違い・限界を述べる 3、結果の比較 1）。不明 4 本のうち 3 本は引用文が引用先を指していない。「背景として言及」と書くと、使っている論文を「触れただけ」と言ってしまう。
- `compares`: 引用先のデータセット・モデルを使っただけ（4 本。PASCAL-5i・Pascal Context で評価、COCO-Stuff からデータを集める、S4 を使う）、引用先や第三者の比較の結果を紹介しただけ（2 本）、背景（2 本）、評価の仕方にならう（1 本）。
- `uses_resource`: 設定にならう（2）、比較（1）、「似ている」「着想を得た」（2）、「使えなかった」の否定（1）、背景（4）。
- `follows_setup`: 手法・部品の採用を設定と読む（3）、引用先のコードを基準線に使う（1）、「〜の代わりに」で設定から外れる（1）、他の研究のやり方の紹介（2）、文の中で踏襲したのは別の論文（1）。
- `s2_result`: S2 の intent `result` は、違いの指摘・手法の紹介・似ている点の文にも付いている（16 本中 10 本が誤り）。
- `contrasts`: 誤り 1 本は BlackMamba ← Mamba の評価結果の報告の違いで、#664（R2-73c）で既に直っている（今の規則で再生すると `compares`）。
- `builds_on`: 不明 1 本は「Ref-NeRF の向きの損失を改変して使う」という部品の改変で、論文全体の「発展」と言うと言い過ぎ。

**表示の推奨と日本語の言い方**（短く平易に。言い過ぎの印を付けたものはその言い方を使わない）:

| 働き | 段階 | 推奨の言い方 | 注意 |
| --- | --- | --- | --- |
| `surveyed` | 出す | 概説で紹介 | — |
| `builds_on` | 出す（今も extends として出している） | 手法を発展 | 部品だけ改変する例があるので「〜の後継」とは言わない |
| `contrasts` | 出す（今も contrasts として出している） | 違いを指摘 | 「批判」「否定」は言い過ぎ |
| `compares` | 控えめ（破線） | 比較の対象（推定） | 「結果を比較」は言い過ぎ（誤りの多くはデータセットを使っただけ） |
| `follows_setup` | 出さない | （出すなら）設定にならう | 手法の採用まで「設定」と言ってしまう |
| `uses_resource` | 出さない | （出すなら）手法・データを利用 | 「資源を利用」は否定・似ているだけの文にも付く |
| `mentions` | 出さない | 引用（今の灰色のまま） | 「背景として言及」は言い過ぎ（強い関係の見落としが 3 割） |
| `s2_result` | 出さない | — | 「結果を比較」は明らかに言い過ぎ（0.25） |
| `cited_only` | 出さない | （出すなら）引用文なし | 「参考文献のみ」は言い過ぎ（S2 が文を返さなかっただけで、本文で論じている場合がある） |

段階は点推定で決めた。標本が小さいので、Wilson 下限まで 0.85 を超えるのは `surveyed` だけ。`builds_on`・`contrasts` は強い関係の金データ（#455、65/70 = 0.929）でも別に測っているので、合わせて「出す」でよい。`compares` は 0.667 で境目（下限 0.49）。控えめに出すなら、本数を増やして測り直すまでは破線と「（推定）」を付ける。

**テスト**（`apps/pipeline/test/lineage/theme/citationFunctionGold.test.ts`、ラベル集 `fixtures/citation-function-gold-v1.json`）:

- 公開ラベルの判定の件数（上の表）と、精度・Wilson 下限の数字を固定する。
- 各引用文を build と同じ道（`classifyS2Pair` → `v1RelationFor` → `citationFunctionFor`、辺の S2 intents / isInfluential を渡す）で再生する。再生で働きが変わる 20 本（`REPLAY_DIFFERS`）は列挙して固定する。ほとんどは再生が 1 文しか見ないため（根拠文の引用は 240 字で切れて手がかりが落ちる、「[32, 33, 46, 60]」のような番号を引用先に結び付けるには同じ組の他の文脈が要る）で、`mentions` になる。1 本（#173）は #664 の修正で `contrasts` から `compares` に変わった。
- 再生で働きが変わらない辺について、働きごとの精度を固定する（`compares` 16/23、`uses_resource` 15/27、`follows_setup` 13/23、`contrasts` 13/13、`builds_on` 18/19、他は公開と同じ）。
- 規則を変えて判定済みの辺が別の働きに動くと失敗する。動いた辺を読み直して判定を付け直し（判定はその働きに対してだけ成り立つ）、数字とこの節を更新する。誤り・不明の辺が「出す」働き（`surveyed`・`builds_on`・`contrasts`）に入ったら必ず失敗する。

**注意**: 判定者が 1 人で、2 人目の読みはまだない。標本は 4 テーマだけで、`builds_on` は 17/20 が NeRF、`surveyed` は 24/30 が SSM に偏っている（その働きの母集団の偏りそのまま）。`mentions` の 421 本、`compares` の 184 本に対して n = 30 なので、精度の幅は ±0.17 程度ある。

### R2-78b 引用の働きの精度を上げる：誤りの型ごとにラベルを外す規則と、表示層の表（#681、#673・#592 の続き）

R2-78 で見つけた誤りの型のうち、ラベルが拠る引用文 1 文から見えるものだけを直した。**変えるのは任意項目 `citation` だけ**で、規則は働きを別の働きに付け替えず、**ラベルを外す**（`citation` を付けない）だけにした（迷うなら外す）。`relation`・confidence・rationale・provenance・強い関係の判定は変わらない。公開中の 16 テーマの S2 規則の辺 2,082 本（強い関係 58 本）を引用文から再生し、`citation` を除いた辺の JSON の sha256 が変更前と一致することを確かめた。公開データはこの変更では書き換えない（次の作り直しから効く）。

**規則**（`apps/pipeline/src/lineage/classify/citationFunction.ts` の `citationFunctionVeto`。`builds_on`・`contrasts`・`surveyed`・`cited_only` には掛けない）:

| 働き | 外す条件（理由 id） | 型 |
| --- | --- | --- |
| `compares` | 「state of the art」だけで比べる語（outperform・compared・〜er than・baselines・comparable・on par with など）がない（`sota_claim_only`） | データセット・ベンチマークで最高性能と言うだけ。引用先がそのデータセットのことが多い |
| `compares` | 引用元の主語（we / our / this paper）がなく「X showed / found that …」（表・図・実験の「shows that」は除く）（`reported_finding`） | 他者の比較の紹介 |
| `follows_setup` | 設定の語（setting・protocol・split・hyperparameter・learning rate・epoch・training・augmentation・code など）がない（`method_not_setup`） | 手法・部品の採用を設定と読む |
| `follows_setup` | 「instead of」（`departs_from_setup`）、「did not follow」などの否定（`negated_use`） | 設定から外れる |
| `follows_setup` | 引用元の主語も「Following X」「taken from」などの主語なしの形もない（`no_actor`） | 他者のやり方の紹介 |
| `uses_resource` | 「unable to use」「have not used」などの否定（`negated_use`） | 否定 |
| `uses_resource` | 「similar to / inspired by X, which (also) uses …」（`similarity_remark`） | 似ているだけ（使っているのは引用先） |
| `uses_resource` | 「we compare」（`states_comparison`）、引用元の主語も受け身（is used など）もない（`no_actor`） | 比較・背景 |
| `mentions` | 「we apply / use / train / follow / evaluate …」（`mention_states_use`）、unlike・instead of・in contrast（`mention_states_contrast`）、outperform・better than・improvement over（`mention_states_comparison`）、「draw inspiration」 | もっと強い関係を見落とした（どれかは 1 文では決められないので外す） |
| `s2_result` | 文に「result(s)」がない、または文がない（`s2_result_without_results`） | S2 の intent `result` が違い・紹介・似ている点の文にも付く |

直さなかったもの（1 文では見えない）: 番号の参照が別の論文を指す（「[23]」が引用先か分からない）、240 字で切れた引用、文の中で踏襲したのが別の論文（「following LM-BFF」で引用先は P-tuning）、「Some of them [20, 1] are evaluated on」のような受け身の第三者の利用、「inspired by Gao et al., we use a few-shot validation set」のような利用と設定の境目。

**精度**（不明は正しくない側。「再生」= 1 文の再生で公開時の働きが再現する辺、「全体」= 判定した全辺で公開時の引用文に規則を掛けたもの。規則はこの標本を読みながら書いたので、どちらも標本内の数字で甘めに出る）:

| 働き | 公開時 | 再生・前 | 再生・後 | 全体・後 | 新しい標本 | 層（測った層 → 画面） |
| --- | --- | --- | --- | --- | --- | --- |
| `surveyed` | 30/30 = 1.000 | 30/30 | 30/30 = 1.000 | 30/30 = 1.000 | — | show |
| `builds_on` | 19/20 = 0.950 | 18/19 | 18/19 = 0.947 | 19/20 = 0.950 | — | show |
| `contrasts` | 14/15 = 0.933 | 13/13 | 13/13 = 1.000 | 14/15 = 0.933 | — | show |
| `compares` | 20/30 = 0.667 | 16/23 = 0.696 | 16/21 = 0.762 | 20/25 = 0.800 | 10/12 = 0.83 | hedged |
| `follows_setup` | 18/30 = 0.600 | 13/23 = 0.565 | 13/17 = 0.765 | 18/22 = 0.818 | 4/4（少なすぎる） | hedged → **hide**（書く） |
| `mentions` | 17/30 = 0.567 | 17/30 = 0.567 | 17/23 = 0.739 | 17/21 = 0.810 | 7/12 = 0.58 | hedged → **hide**（書く） |
| `uses_resource` | 16/30 = 0.533 | 15/27 = 0.556 | 15/22 = 0.682 | 16/24 = 0.667 | — | hide（書かない） |
| `s2_result` | 4/16 = 0.250 | 4/16 = 0.250 | 3/4 | 3/4 | — | hide（書かない） |
| `cited_only` | — | — | — | — | — | hide（書く。参考文献リストの事実） |

外れた判定済みの辺は 33 本（再生）。正しいものを外したのは #162（s2_result、「DSS を定める組み合わせ」で結果の語がない）だけで、#175 は切れた引用が再生で `mentions` になったもの（build は全文を見て `contrasts` のまま。`contrasts` には規則を掛けない）。公開中 16 テーマ（2,082 本）では、`mentions` 1,323 → 1,271、`compares` 311 → 275、`follows_setup` 74 → 52、`uses_resource` 120 → 0、`s2_result` 24 → 0（書かない）。外れた文を読むと、ほとんどが第三者の紹介・ベンチマークでの最高性能・引用元の利用や違いの文だった。

**正直な見積もり**: 規則は同じ 201 本を見て書いたので、新しい標本では数字が下がると見るべき。外れた辺は再判定しなくてよい（新しい主張をしない）が、残った辺の精度は標本内の値。`compares`・`follows_setup`・`mentions` は 0.74〜0.82 の範囲で、下がっても 0.65 は保つと見込むが、Wilson 下限は 0.5 台（n = 17〜25）。新しい標本（各 30 本、今回の規則の後の公開データから）で測り直すまでは hedged のまま。

**層の表**（`packages/core/src/citation-function/tiers.ts`、`CITATION_FUNCTION_TIERS`、2026-12-06）: 働きごとに公開時・再生後・全体後の件数を持ち、層は数字から決まる（`tierForPrecision`）。見積もり = 再生後と全体後の低い方。show ≥ 0.85、hedged ≥ 0.65、それ未満は hide。規則をこの標本で直した働きは、しきい値に 0.05 の余裕を足す（標本内の甘さの分）。判定が 10 本未満なら hide。`uses_resource` は 0.667 で 0.65 は越えるが余裕の内なので hide、`s2_result` は 4 本しか残らないので hide。テスト（`citationFunctionGold.test.ts`）が表の数字と正解ラベル集から数えた数字の一致、層が数字から決まることを確かめる。

**書くか、UI で隠すか**: hide の働き（測って信頼できないもの）は**パイプラインが書かない**（`citationDetailFor` が `write: false` の働きを捨てる）ことにした。理由: 系譜ファイルは公開データで、CSV の書き出しや外部の利用者は UI の層の表を読まない。ファイルに残ったラベルは UI が隠しても主張として読まれる。測り直しは正解ラベル集の再生（ファイルではなく分類器の道を通す）でできるので、ファイルにラベルが無くても困らない。例外は `cited_only`: 文を読んだラベルではなく「S2 の参考文献リストにある」という事実なので書き続け、UI だけが隠す。Web は `apps/web/lib/lineage/citation-function.ts` の `citationFunctionDisplay` が同じ表（画面の層 `tier`）を読み、hide・未知の働きは今の「引用」のまま、hedged は破線と「（推定）」。今は `parseArtifact` がまだ `citation` を捨てるので、画面は変わらない（働きを描く PR がこの関数を通す）。

**新しい標本での測り直しと、書くことと画面の層を分けたこと**（Opus レビュー、2026-12-06）: 規則を書いた後の公開データから、規則を見ていない辺を新しく選んで判定した（判定者は 1 人。二人目の判定はない）。

| 働き | 新しい標本 | 標本内（再生後）と合わせた値 | 標本内・再生後の Wilson 下限（95%） | 新しい標本の Wilson 下限 |
| --- | --- | --- | --- | --- |
| `compares` | 10/12 = 0.83 | 26/33 = 0.79 | 16/21 → 0.55 | 0.55 |
| `follows_setup` | 4/4（少なすぎて精度を言えない） | 17/21 = 0.81 | 13/17 → 0.53 | 0.51 |
| `mentions` | 7/12 = 0.58 | 24/35 = 0.69 | 17/23 → 0.54 | 0.32 |

読み方: 標本内の数字（0.74〜0.82）は規則を同じ 201 本で書いたので甘い。新しい標本は小さく、Wilson 下限はどれも 0.5 台かそれ以下で、0.65 を保つとはまだ言えない。`compares` は新しい標本でも 0.83 で、hedged（破線・「推定」）のまま。`mentions` は新しい標本で 0.58 と 0.65 を下回り、しかも公開中の `mentions` 855 本のうち 433 本は引用文がなく、そもそも測っていない。`follows_setup` は新しい標本が 4 本しかない。

決定: **書くこと（`write`）と画面の層（`tier`）を分けた**。`write` は測った層（`tierForPrecision`）に従う（hide と測ったものだけ書かない）。画面の層は、測った層を `displayOverride`（理由の文付き、下げる向きだけ）で下げられる。`mentions` と `follows_setup` は測った層は hedged のまま `write: true`（`mentions` は `cited_only` と同じく主張のない「引用」で、データに残しても強い主張にならない。測り直しにも使う）だが、画面では hide（今の灰色の「引用」）。`uses_resource`・`s2_result` は hide で書かない、`compares` は hedged、`surveyed`・`builds_on`・`contrasts` は show のまま。テスト（`packages/core/test/citation-function-tiers.test.ts`）は「`write` = 測った層 ≠ hide（測るものがなければ書く）」「画面の層 = 上書き ?? 測った層」「上書きは下げる向きだけで理由がある」と、働きごとの表（画面・測った・書く・上書き）を明示的に固定する。

残り: 新しい標本を各 30 本まで増やし、二人目の判定を付けて測り直す。`mentions` の引用文のない 433 本は、文がないので働きを主張できない（画面は「引用」のまま）。`uses_resource` の rationale 文と basis `none` のラベルの件は別 Issue。

### R2-78b の続き: `uses_resource` の rationale 文から利用の断定を外す（#684 タスク 1）

R2-78b で `uses_resource` は精度が低い（0.67〜0.68）として `citation.function` に書かなくしたが、辺の rationale 文は `s2Relations.ts` の `ruleSentence` で今も「「B」は「A」のデータ・コード等を利用している」と断定していた（#684 の実測: 公開中の 15 テーマで 227 本、すべて `baseline_only`、強い関係 0 本）。文を「「B」(年) は 「A」(年) を引用している（利用かは未確認）」に変えた。後ろの判定方法の注記と引用文はそのまま。

- 変わるのは rationale の文だけ。関係の種別・confidence・強い関係の判定・`builds_on`／`compares_with`／その他の文は変えていない。辺の evidence の sha（`s2EvidenceSha`）と `citation.quote_sha256` は rationale 文を含まないので変わらない。LLM 経路が規則の文だけを残す置換（`/（Semantic Scholar[^）]*）。.*$/`）も効く（テスト `test/lineage/theme/usesResourceRationaleR684.test.ts`）。
- データは作り直していない。テーマ・学会の lineage（例: `data/published/aaai-2026/lineage.json`）は、次に作られた・作り直されたときから新しい文になる。監査の `input_sha256` はファイル全体の sha なので、監査済みテーマはこの変更のためだけに作り直さない。

### R2-79 引用の働きを線の描き分けに使う（#679、#592 の続き、表示だけ）

R2-78（#673、PR #675）で測り、R2-78b（#681、PR #682）で表にした働きごとの層を、テーマの家系図で使う。**層の表は R2-78b の `packages/core/src/citation-function/tiers.ts`（`CITATION_FUNCTION_TIERS`）ひとつだけ**で、この PR は表を持たない。表のファイルの末尾に閲覧側の名前（`CitationTier` = `CitationFunctionTier`、`CITATION_TIER_MEASURED_AT` = 表の測定日、`citationTierOf(fn)` = 表示の層、無い・未知は hide）だけを足した（`@paperpilot/core/citation-function/tiers`）。日本語名と破線の判断は Web の `citationFunctionDisplay`（`apps/web/lib/lineage/citation-function.ts`）が持つ。

**ひとつの門**: 線の色・模様（`citationLook`）、`edgeStyle` に渡す層、線の読み上げ名、ツールチップ、根拠パネル、凡例は、どれも `citationFunctionDisplay(edge.citation)` の結果だけを見る。生の働きや測った層からは描かない。`null`（hide・未知・不正）は今の灰色の「引用」のまま。

| 働き | 画面の層（R2-78b） | 線 | 日本語名 | 数の言い方 |
| --- | --- | --- | --- | --- |
| `surveyed` | show | 青緑（`--rel-surveyed`）の点々の線、少し太く濃く | 概説で紹介 | 出さない |
| `builds_on` | show | 今の「拡張」の線のまま（`extends` の辺にしか付かない） | 手法を発展 | 出さない |
| `contrasts` | show | 今の「対比」の赤のまま | 違いを指摘 | 出さない |
| `compares` | hedged | 紫（`--rel-compares`）の長い破線（9 5）、不透明度は控えめ | 比較の対象（推定） | 「おおむね 4 本に 3 本が正しい」 |
| `mentions`・`follows_setup` | hide（書くが描かない。R2-78b の `displayOverride`） | 今の灰色の「引用」のまま | 出さない | — |
| `uses_resource`・`s2_result` | hide（書かない） | 今の灰色の「引用」のまま | 出さない | — |
| `cited_only` | hide | 今の灰色のまま | 出さない | — |

- **読み込み**: Web の `parseArtifact` は `citation` を型付きでそのまま通す。`@paperpilot/core/citation-function` の `citationDetailProblem`（閉じた enum・関係との組み合わせ）で検証し、不正なものはその辺から捨てる（ファイル全体は拒否しない。表示だけの項目なので `s2_signal` と同じ扱い）。
- **描き方**（`apps/web/lib/lineage/edge-style.ts`）: `citationLook(relation, display)` が `baseline_only` の辺の `surveyed` / `compares` にだけ色と模様を返す。色だけで区別しない（点々・長い破線）。`edgeStyle` の `citationTier` は表示の層（`display?.tier ?? "hide"`）で、出す段階の引用の線を幅 2・不透明度 0.7、控えめを 1.5・0.5 にする（強い関係の 0.9 より下、引用の層のまま）。選択・経路・本流・ポインタを当てた論文のフェード・S2 の影響の印（幅 3）が今まで通り勝つ。`citation` のない辺・hide の辺は、幅・不透明度・クラス・模様・読み上げ名がすべて今と同じ。
- **「上向き・横向き」の破線との重なり（決定）**: 働きの模様が #461 の破線（5 4）を黙って置き換えないよう、両方が当たる辺では**模様を交互にする**（`edgeDash`: 概説で紹介は「0.1 4 5 4」= 点と短い線、比較は「9 5 5 4」= 長い線と短い線）。6 通りの組み合わせはすべて別の模様で、色だけの手がかりにならない。`data-not-downward` 属性も残る。凡例の文で「上向き・横向きの線では、働きの模様と点線の短い線が交互になる」と言う。代わりの案（破線は残して働きは色だけ、矢印の印を足す）は、色だけの区別になる・SVG の marker を増やす、ので採らなかった。
- **数の言い方**: 読者向けに小数（「精度 0.67」「1.00」）は出さない。控えめの働きだけ、表の控えめな見積もり（`estimatedPrecision` = 正しい/判定）を簡単な分数に丸めて「おおむね 4 本に 3 本が正しい」と言う（`citationReliabilityJa`、分母 2〜10 で差 0.04 以内）。出す段階は 30 本程度の標本で「1.00」と書くと言い過ぎなので数を出さない。凡例にも小数はない。
- **名前**: 線の読み上げ名に「（引用の働き: 概説で紹介）」、ツールチップに「引用の働き: 比較の対象（推定）（おおむね 4 本に 3 本が正しい）」、根拠パネルに「引用の働き」の行（「引用文からの自動推定」と、控えめなら数の言い方）。hide の働きはどこにも名前を出さない。
- **凡例**: 「この図の読み方」の線の節に、そのテーマの辺にある hide でない働きをすべて並べる（`citationLegendKinds`: 辺を 1 回なめ、表示が `null` でなく、関係が `relationForCitationFunction` と一致する＝パーサと同じ規則のものだけ）。並び順 `CITATION_LEGEND_ORDER` は表の hide でない働きを全部含む（テストで固定。表で働きが show / hedged に上がったら凡例の文も足さないと失敗する）。見本は `role="img"` の小さな SVG で、読み上げ名は「青緑の点々の線: 概説で紹介」のように色・模様・名前。
- **コントラスト**（WCAG 1.4.11、図形 3:1）: `--rel-compares` を oklch(68% 0.1 310)（背景 `--color-bg` に 2.9:1）から oklch(60% 0.12 310)（4.0:1）に上げた。控えめな見た目は長い破線・低い不透明度・「（推定）」で出す。`--rel-surveyed` は 4.3:1。なお、引用の線は不透明度を下げて描く（灰色の引用 0.28、控えめ 0.5）ので、描かれた線の実効コントラストは今の灰色の線と同じく 3:1 を下回る。ポインタを当てる・選ぶと不透明度 1 になる。
- **変えないもの**: `relation`、強い関係の数、関係ごとの数、配置、並び順、検索、CSV/BibTeX の書き出し、本流の計算。時系列ビュー（`ThemeTimeline`）と会議の系譜は描き分けない（今回の範囲外）。
- **公開中のテーマ**（今の公開ファイル。R2-78b の作り直し前でも、表示の門が hide の働きを描かない）: `citation` があるのは 4 テーマ。Semantic Segmentation（138 辺）は、概説で紹介 7 本（青緑の点々）・比較の対象（推定）28 本（紫の長い破線）の引用の線 35 本が描き分けられ、違いを指摘 1 本は今の「対比」の赤のまま名前が付く（名前の付く辺 36 本）。mentions 66・cited_only 19・uses_resource 7・follows_setup 3 は灰色のまま。Prompt Tuning（482 辺）は比較 58・概説 3（描き分け 61）、Neural Radiance Fields（600 辺）は比較 51、State Space Models（444 辺）は比較 51・概説 45。E2E の視覚・a11y の対象（名前順で最初の chain-of-thought-prompting）には `citation` がないので描画は変わらない。
- **テスト**: core `citation-function-tiers.test.ts`（R2-78b の表の明示テストと、閲覧側の名前）。web `test/lineage/edge-style.test.ts`（段階ごとの幅・不透明度、選択などが勝つこと、模様の交互、凡例の種類と関係の一致、凡例の順が表の hide でない働きを網羅、数の言い方）、`test/lineage/core.test.ts`（`citation` の通過と不正の破棄）、`test/lineage/citation-function-display.test.ts`（門）、`test/themes/citation-function-view.test.tsx`（`citation` のないテーマの線を origin/develop のコードで記録したスナップショットと一致させる、hide の働き（mentions・follows_setup を含む）を付けても描画が同じ、線の色・模様・読み上げ名・ツールチップ・凡例・根拠パネル、上向きの辺で模様が交互になること、小数を出さないこと）。
- **残り**: 精度は 1 人の判定・小さな標本（R2-78b の Wilson 下限は 0.5 台）。測り直しで層が変わったら `tiers.ts` の表だけ直す（画面はその表から決まる）。

### R2-76（#671）dataset/benchmark 論文を家系図から外す

オーナー依頼（2026-12-06）: Semantic Segmentation の家系図（34 ノード、run 47628731415）に ADE20K・SYNTHIA・COCO-Stuff・Playing for Data（GTA5）・PASCAL-Context のデータセット論文が入っていた。分野の論文はみなこれらで評価するので、参考文献として入ってくる。手法の家系図（アイデアの系譜）には入れない。家系図が厳しくなる向きだけで、公開の基準・since-year の方針は変えない。

- **規則**（`theme/datasetPapers.ts::datasetPaperReason`、精度優先）: そのノード自身の記録が「データセット・ベンチマークの論文」と言い、手法の論文とは言っていないものだけを外す。
  1. OpenAlex の Work `type` が `dataset`（`toThemeNode` が公開ファイルの外に持つ。公開のバイトは変わらない）
  2. 題名に dataset の語を持たない定番のデータセット論文の一覧（題名の完全一致）: Microsoft COCO、COCO-Stuff、Playing for Data（GTA5）、PASCAL-Context（オーナー指定。論文は DPM の改良も出しているが、分野では PASCAL-Context のデータセット論文として引かれる）、ImageNet（2009）、PASCAL VOC、KITTI、CIFAR、SQuAD
  3. 題名の節（コロンの前、またはコロンの後）の主要部が dataset / data set / benchmark / corpus（節の最後の語に限り challenge）の名詞句: 「The SYNTHIA Dataset: …」「… Through the ADE20K Dataset」「Cityscapes Dataset for …」「MatrixCity: A Large-scale City Dataset for …」「GLUE: A Multi-Task Benchmark and …」「ImageNet Large Scale Visual Recognition Challenge」、それと「<名前>: Benchmarking …」。名詞の前の修飾語に手法の語（model / network / learning / training / distillation …）や前置詞・機能語があれば当てない（「Dataset Distillation」「Improving Neural Networks on the CIFAR-10 Benchmark」「Benchmarks, Baselines, and Building Blocks …」「The Challenge of Realistic Music Generation」は残る）
  4. 要旨（公開ノードの `short_abstract`/`tldr`）が名前のついたデータセット・ベンチマークを論文の貢献として出している（「we introduce B-Pref: a benchmark …」「we propose GraphRAG-Bench, a comprehensive benchmark …」）、かつ自分のモデル・手法・枠組みを出していない。「We present Imagen, a … diffusion model … we introduce DrawBench, a … benchmark」・「we also introduce LitQA」・名前のない「we collect a dataset of …」（InstructGPT）は残る
  - keep リスト（ImageNet Classification with Deep CNNs、Unsupervised Domain Adaptation by Backpropagation）はすべてに優先する
- **適用の場所**（`build.ts`）: 記録の取り違えの除去（R2-22）の直後、辺の整列・孤立ノードの剪定・root の選択・公開の検査より前。外したノードの辺も消え、辺のなくなった非 seed ノードは既存の剪定で落ちる。seed（focus）は外さない（seed の集合が変わるため。当たればログに `kept dataset/benchmark-like seed` と出す。公開中の 15 テーマでは 0 本）。ログは 1 本ずつ `topic gate: excluded dataset/benchmark paper <id> (<理由>)`、meta に `excluded_dataset_papers: [{id, reason}]`（外したものがあるときだけ。無いビルドはバイト単位で同じ）
- **守りとの関係**
  - 不完全ビルドの守り（exit 4、`expansionGateBlocks`）: 公開中のノードのうち規則に当たるもの・その辺・それにしかつながっていなかった非 seed ノードは「失われた」と数えない（`intentionalLosses`。判定は公開中のノード自身で行うので、今回のビルドが取れたかどうかに左右されない）。ほかに失われたものがあれば今まで通り拒否し、理由に「not counted: N dataset/benchmark paper(s) excluded on purpose, M node(s) linked only to them」と書く（#568 の merged-id の内訳と同じ書き方）
  - publish guard（exit 6）: 数での比較（50% 未満で拒否）なので、数本を外しても止まらない。下の再生ではどのテーマも公開の段（unaudited / audited）は変わらない
  - `--match-published`: 公開中の `meta.depth` を読むだけで id は見ないので、外した id で再公開が止まることはない
- **再生**（公開中の 15 テーマ・741 ノード、2026-12-06 の develop）。外れるのは 4 テーマ 12 本。**監査済み 4 テーマは 0 本**:

| テーマ | 外れるノード | 理由 |
|---|---|---|
| semantic-segmentation（34 → 29 ノード、138 → 94 辺、強い関係 1 → 1） | W2507296351 Semantic Understanding of Scenes Through the ADE20K Dataset / W2431874326 The SYNTHIA Dataset / W2561196672 COCO-Stuff / W2487365028 Playing for Data / W2125215748 The Role of Context …（PASCAL-Context） | 題名 2・一覧 3 |
| retrieval-augmented-generation（83 → 76、269 → 243、強い関係 2 → 2） | W4391376072 MultiHop-RAG: Benchmarking … / W4403560390 CRUD-RAG: A Comprehensive Chinese Benchmark … / W4403753183 RAGBench: Explainable Benchmark … / W4417097190 When to use Graphs in RAG（要旨: GraphRAG-Bench） | 題名 3・要旨 1。辺がなくなる 3 本（Gen-IR@SIGIR 2023、Citation-Enhanced Generation、Lift Yourself Up）も剪定で落ちる |
| reinforcement-learning-from-human-feedback（65 → 63、349 → 333、強い関係 5 → 5） | W3189373776 B-Pref: Benchmarking … / W4366341216 OpenAssistant Conversations（要旨: 「we release OpenAssistant Conversations, a … corpus」） | 題名 1・要旨 1 |
| neural-radiance-fields（67 → 66、600 → 583、強い関係 23 → 23） | W4390871896 MatrixCity: A Large-scale City Dataset … | 題名。root は辺の数で選び直され W3215589927 → W3163847416 になる |

  - 強い関係の数はどのテーマも変わらない（外れるノードはすべて baseline_only の辺だけ）
  - 作り直しの後、外れた 12 本の id への直リンク（`?paper=<id>`）は「見つからない」になる
- **取りこぼし（受け入れる）**: 名前のないデータセットを出す論文（「we present a new synthetic question-answering dataset called PrOntoQA」の Language Models Are Greedy Reasoners、「we release our dataset」の Red Teaming）、「Benchmarking Graph Neural Networks」のように名前のない「Benchmarking …」、題名に何も出ない新しいデータセット論文。拾うには「要旨の最初の 2 文で名前のないデータセットを出し、手法を出さない」などの規則と評価セットが要る
- **止め方**: `PAPERPILOT_EXCLUDE_DATASET_PAPERS=off`（`buildThemeLineage` の `excludeDatasetPapers: false`）
- **テスト**: `datasetPapersR276.test.ts`（公開 15 テーマ 741 ノードの題名と関係する要旨の固定値で、テーマごとの除外の集合を完全一致で固定。監査済み 4 テーマは公開ファイルそのもので 0 本。正例・反例 35 件、要旨・OpenAlex type・keep リスト・seed・環境変数、exit 4 の数え方）、`datasetPapersBuildR276.test.ts`（偽の取得で `buildThemeLineage` を回し、除外・ログ・meta・切ったときに残ること、データセット論文が無いビルドは on/off でバイト一致）
- **公開データ**: このマージでは変わらない。各テーマを作り直したときに効く（監査済み 4 テーマは作り直しても変わらない）

- **レビュー（#672、Opus）で足したこと**: 題名の規則が手法の論文を外していた（会議カタログで規則に当たった 1,355 本の題名の中に約 110 本）。直したのは次の 4 点で、公開 15 テーマの再生の結果（上の 12 本）は変わらない
  1. 節の頭の動名詞は動詞として読む（「Synthio: Augmenting Small-Scale Audio Classification Datasets …」「Domain2Vec: Vectorizing Datasets to …」「WeightCLIP: Aligning Datasets and Models …」「Distilling Long-tailed Datasets」は残る）。冠詞の後の「A Challenging Benchmark」や、課題名の名詞（Reasoning / Grounding / Question Answering … Benchmark）、ハイフンの複合語（OCR-Reasoning Benchmark）は修飾語のまま
  2. 題名がデータセットの隣に手法を出していれば残す: dataset / benchmark の後の and（&）の並びに method / model / framework / approach / algorithm / agent / system / architecture / network / pipeline / baseline / solution が来るもの（「LiSu: A Dataset and Method …」「Mosaic3D: Foundation Dataset and Model …」「A Benchmark and Multi-Agent Framework」、カタログで 75 本）、with の後に自分の手法（algorithm / framework / method …、models は評価対象なので数えない）が来るもの、「<名前>: Benchmarking and Improving / Enhancing / Optimizing …」（評価の動詞 Evaluating / Analyzing / Understanding / Investigating / Dissecting … のときだけベンチマークのまま、カタログで 34 本が残る側）。この題名の印は要旨の規則も止める。前置詞（over / across / through …）の後の dataset 語（「UniversalRAG: … over Corpora of …」）、定形動詞を含む節・「Position:」の論文も当てない。トレードオフ: and の後が手法でない名詞（「A Dataset and Benchmark」「A Benchmark and Metric」「A Benchmark and Empirical Study」）の純粋なベンチマーク論文は今まで通り外す
  3. 題名の規則に当たっても、要旨（または tldr）が「we propose / present / introduce … model / framework / method …」（`METHOD_INTRO`）と言っていれば残す。定番の一覧と OpenAlex type=dataset には効かせない。公開 15 テーマで当たって残るものは 0 本（MatrixCity の「we developed a pipeline」は過去形なので当たらない）
  4. 要旨だけの規則は、完全な文の中の紹介だけを数える。公開の要旨は切られている（テーマは約 1,000 字、741 本中 578 本が「…」で終わる。カタログは約 300 字）ので、切れた最後の断片（「we introduce X: a benchmark and a…」の続きが手法かもしれない）は読まない。公開中で要旨だけで外れる 2 本（OpenAssistant Conversations、GraphRAG-Bench の論文）は紹介の文が切れ目より前で完結しているので残して外す。B-Pref は題名（「B-Pref: Benchmarking …」）で外れる
  - exit 4 の数え方: 公開中のノードには OpenAlex の type が無いので、type=dataset だけで外したノードは公開中のノードを見ても判定できず、失われたと数えられていた。今回のビルドの `meta.excluded_dataset_papers` の id（理由「OpenAlex type dataset」を含む）も意図した除外として数える（`intentionalDatasetExclusion`）。スキーマは変えない
  - PASCAL-Context（W2125215748）は混在の論文（データセットと DPM の改良）で、オーナー指定により一覧で外す（題名・要旨の規則の拒否は効かない）
  - 精度の確認（会議カタログ）: 規則に当たる論文は 1,355 → 1,158 本（題名 1,292 → 1,148、要旨 63 → 10。新たに当たる本は 0）。残りから無作為に 40 本を 3 回読んだ: 1 回目 39/40（Position: の論文 → 直した）、2 回目 38/40（UniversalRAG、「… Dataset with an Evidence Curation Based Solution」→ 直した）、直した後の新しい 40 本（前の標本を除く）で 40/40
  - テスト: `datasetPapersReviewR276.test.ts`（上の誤りの題名 13 本、and の後が手法の 75 本・Benchmarking and の 34 本を残す、評価の動詞の 8 本・純粋なベンチマークの形は外す、要旨の手法の紹介による拒否、切れた要旨、exit 4 の type=dataset）。固定値 `fixtures/dataset-papers-review-r276.json`

#### Semantic Segmentation に定番の手法論文（FCN・U-Net・DeepLab・PSPNet・SegFormer・Mask2Former）が無い理由（調査のみ、方針は変えない）

- **引用数の上限が主因**: 参考文献・引用する論文は「seed の最大引用数 × 2」を超えると落ちる（`seedFilters.ts::filterOffTopicRefs`、R2-37 以前からの off-topic 対策）。seed の最大は CCNet の 3,797 なので上限は約 7,594。OpenAlex の値は FCN 45,265、U-Net 118,871、DeepLab 25,569、PSPNet 18,380、DeepLabv3+ 24,787、SegFormer 12,291 で、すべて上限の上。S2 の `methodology` intent があれば残るが、このビルドは OpenAlex が主の取得（s2 expansion 0）なので intent が付かない。`lineage_ceiling_exempt.json` にも分野の項目が無い
- **since-year 2018 は seed の検索だけ**に効く（参考文献には効かない。2014〜2017 年の参考文献 11 本が入っている）。ただし 2015〜2017 年の FCN・U-Net・DeepLab・PSPNet は seed になれない。survey の参考文献から定番の論文を seed にする仕組み（R2-17）は、検索結果の survey 2 本が上位 20 の外（#22・#24）だったので 0 本だった
- **Mask2Former**（6,331）は上限の下だが、深さ 1 では seed を引用する論文を seed ごとに 4 本しか取らず、題名が「Universal Image Segmentation」でテーマの語を含まないので、後の論文として入る条件（題名がテーマについて）も満たしにくい。前身の MaskFormer（Per-Pixel Classification is Not All You Need …）は入っている
- 直すなら（オーナー判断が要る）: 分野の定番を `lineage_ceiling_exempt.json` に足す（#557 と同じやり方）、または深さ 2 の作り直し。どちらもこの変更には含めない

### R2-80（#706）短い題名の preprint / 学会版を安定 ID と著者の錨でまとめる

Knowledge Distillation の家系図に "Deep Mutual Learning" が 2 ノード（2017 arXiv `W2951168573`・次数 6 と 2018 CVPR proceedings `W2620998106`・次数 26）で入っていた。正規化題名が 3 語で `titleIdentityKey` が `null`（"title" 索引に入らない）、コロンが無いので `versionedTitleName` も `null`（versioned 索引に入らない）。両者を結ぶ安定 ID を OpenAlex が持たないため、比較そのものが一度も行われなかった。診断と過剰マージ評価は #706 のコメント（2026-12-10、判定「実装可」・案 A）。

- **規則 `short-title-anchored-v1`**（`dedup.ts`）: 正規化題名の**完全一致**は候補を選ぶためだけ（2 語以上・`titleIdentityKey` が `null` の短い題名を `TitleIdentity` の短い題名索引に登録）。同一と判断する根拠は `isVersionedPair` から切り出した共通の錨 `sameWorkAnchors`（挙動は不変）: 年がともに既知で差 1 以内、版番号の互換、第一著者一致＋姓集合の包含（2 名以上）、arXiv id がちょうど片方だけ、10.48550 以外の DOI が 2 つあって異なれば拒否。該当が複数なら統合しない（fail closed）。題名だけでは統合しない（絶対ルール 17 の「明示した代替規則」）。
- **使う場所**: `resolveWithRule` の中だけ（順序 title → versioned → short）。`resolve()`（cross-node pass・walk 索引）と `mergeDuplicateTitleNodes` は変えない。統合は `canonicalise` / `admitList`（辺を作る前）で起き、`meta.version_merges` に規則名付きで記録（`VersionMerge.rule` は 2 規則の union）。集計ログは規則ごとの件数。
- **レビュー（Qwen）で足したこと**: コロン付き題名が短い題名索引にも入る角ケースで、versioned が 2 ヒットで曖昧（#637 の fail closed）なのに short が完全一致 1 ヒットで統合してしまう迂回があった（例: "ABC: Def" と "ABC v2: Def" が両方登録された状態の venue 版 "ABC: Def"。公開 16 テーマに実例 0）。**versioned の hits が 2 件以上のときは short を試さず `null` を返す**（規則横断の fail closed。新規則のみの narrowing で `isVersionedPair` と既存の統合挙動は不変）。テストで固定。ほかに負例 2 件（年が unknown・第一著者一致でも姓集合が包含されない）を追加。
- **古典候補の経路**（`bfs.ts::addInfluentialClassics`）: 別レコード判定を `resolve()` → `resolveWithRule()` に替えた。該当したら従来どおり追加せずに飛ばし、**ログに規則名を出すだけ**（候補はノードにならず捨てられるので `version_merges` には載せない。`build.ts` と結果の型は不変）。副作用として既存の `versioned-title-v1` もこの経路で効くようになる（案 A の範囲を少し超える挙動変更。PR 本文に明記）。
- **テスト**（`shortTitleDedup706.test.ts`、20 件）: 単体（DML 両順・ノード形/候補形の両方・`resolve()` は `null` のまま・負例: 第一著者違い/両方 arXiv/どちらも arXiv なし/年差 2/年 unknown/姓集合が包含されない/会議 DOI 2 つ/著者 1 名/曖昧 2 件/1 語題名/"Cats and dogs" 別チーム/規則横断 fail closed）、BFS 結合（別リスト・同一リストで 1 ノード、`versionMerges` に新規則 1 件、**辺の集約**: 統合側 ID を参照する辺 0・(src,dst,relation) 重複なし・生存ノードの隣接 = 両レコード由来の和集合）、古典候補（short / versioned の twin が 2 つ目のノードを作らずログに規則名）。修正なしの RED: 6 failed | 14 passed（20 件中。挙動を develop に戻し定数 export だけ残した状態で実測）。GREEN: 20 passed。`test/lineage` 全体 145 ファイル・1,891 passed + 1 expected fail（既存）。既存の `versionedTitle` / `versionedTitleVersionToken` / `identityDedup` / `bfsInListDedup` は無修正で GREEN。
- **オフライン走査**（公開 16 テーマの全ノードペア、実装後のコードで再走査）: 新規則の候補は **KD の DML 1 組だけ**（正解 1・誤り 0）。**audited 4 テーマ（FlashAttention・GNN・MoE・ViT）は新規マージ 0**。RAG の GNN-RAG 1 組は `versioned-title-v1` の既知の取りこぼし（R2-70 より前のビルド。次の作り直しで統合される。新しい不具合ではない）。
- **不変証明の限界**: この修正は canonicalise 段（公開前の候補集合。pending に置かれた候補を含む）に効くため、公開ノード集合への適用だけでは再生成時の不変を証明できない。audited 4 テーマはこの修正のために作り直さない（`allow_reaudit` は使わない）。再生成時の証明は replay またはユーザー判断が要る（PR 本文に明記）。
- **公開データ**: この PR では変わらない。作り直しは 2026-12-11 にユーザー判断で完了（`allow_shrink` 承認。regen-themes run 48710273920 / 48715437847＝13:02 / 13:44 JST、both success、data commits 281ff969 / e5ca91d8）。再計測: 公開ノード 75 → 74・辺 564 → 547・強い関係 17 → 14（extends 12・contrasts 2。extends の 1 減は本規則の DML 統合、contrasts の 2 減は R2-73d）。DML 1 ノード（`openalex:W2951168573`・次数 15）・`meta.version_merges` 1 件（`short-title-anchored-v1`）・「Distilling … → DML」の `extends` 2 → 1。audited 4 テーマ（FlashAttention・GNN・MoE・ViT）は無 diff。live 検証済み（`generated_at` 2026-12-11T04:46:16.038Z・tier unaudited・commit e5ca91d8 とバイト一致）。
- **新しい API 呼び出し**: なし（取得済みレコードの題名・著者・arXiv id・DOI だけ）。
- **既知の限界（仕様として残す）**: 2 レコードがどちらも seed（focus）として入った場合は fold を通らないので統合されない。今回の DML は 2 件とも非 focus。

### R2-80 の続き（#1081）著者が 1 人の短い題名と、残った重複の扱い

通し練習 A（2026-12-28、公開なし）の Object Detection に「Fast R-CNN」が 2 ノードで入った（ICCV 版 `W1536680647` と arXiv 版 `W2951548327`）。

- **すり抜けた理由**: 題名は 3 語なので、題名の規則（4 語以上）にも版違いの規則（コロンが要る）にも入らず、`short-title-anchored-v1` だけが比べる。その錨のうち「姓が 2 つ以上一致」だけを満たせない。著者が Ross B. Girshick 1 人だから。年（2015 と 2015）、片方だけの arXiv id（1504.08083）、会議の DOI が 1 つ（10.1109/iccv.2015.169）は満たしていた。**著者 1 人の短い題名の論文は、どれも同じ理由で必ず通り抜ける**。共有する ID は OpenAlex の記録に無いので、別名の統合も効かない。
- **規則 `short-title-solo-author-v1`**: 正規化した題名が完全に同じ短い題名で、次をすべて満たすときだけまとめる。両方とも著者がちょうど 1 人で、姓と名が一致する（頭文字だけは不可、ミドルネームの頭文字が食い違えば不可）。年の差 1 以内。arXiv id は片方だけ。もう片方に出版社の DOI がある。該当が 2 件以上なら何もまとめない。改題された版（`versioned-title-v1`）は今まで通り著者 2 人以上が要る。
- **まとめ方は #706 と同じ**: 辺を作る前に、先に入ったノードの ID で扱う。年と引用数は先に入った記録のもの、focus は seed のもの。`meta.version_merges` に規則名で残る。
- **残った組の扱い（`findSamePaperPairs`）**: 変わったテーマだけを、公開前の検査（`checkServedChanges` = data-only の検査と Container の関門の G2）で見る。
  - **止める**: arXiv id か DOI が同じ、または題名が完全に同じで上の錨（著者 2 人以上か 1 人）を満たす組。
  - **知らせるだけ（`::warning::`）**: 題名だけが同じ組と、改題された版らしい組。
- **そう分けた根拠（実データ）**: 監査済み 4 テーマの snapshot の OpenAlex 3,427 件と S2 3,212 件、リポジトリの取得キャッシュ 12,043 件で数えた。「止める」に当たる組は 65 で、読んだ限りすべて同じ論文だった。題名だけの組には別の論文が多い（"Stochastic Processes"、"Deep Learning"、"Probabilistic Graphical Models"、"Character-based Neural Machine Translation" など）。改題された版らしい組は公開中の RAG に 1 組（GNN-RAG）あり、止めると公開中のテーマが通らなくなる。
- **公開データへの影響**: 公開中の 16 テーマ（817 ノード）で、「止める」0 組、新しい規則でまとまる組 0。監査済み 4 テーマの snapshot の候補全体でも、新しい規則でまとまる組は 0。
- **既知の限界**: 2 件とも seed の場合はまとまらず、「止める」に当たれば公開されない。2 件目の ID への引用は、短い題名では cross-node pass がまとめ先に読み替えない（#706 から同じ）ので、その分の辺は入らないことがある。全表の promote（コードの変更を含む公開）は data-only の検査を通らないので、この検査も通らない。

### R2-80 の続き（#1081）何年も後に再掲された論文

公開中の Generative Adversarial Networks に同じ論文が 2 ノードで載った。NeurIPS / arXiv 版（2014、`W4298289240`、arXiv 1406.2661、引用 10,403）と Communications of the ACM の再掲（2020、`W3096831136`、10.1145/3422622、引用 23,419）。つながりも 5 本と 17 本に割れていた。

- **すり抜けた理由**: 題名は 3 語なので `short-title-anchored-v1` だけが比べる。題名・著者 8 人・片方だけの arXiv id・出版社の DOI が 1 つ、は満たすが、年の差 6 が上限（1 年）を超える。年だけを 2015 に変えると今の規則でまとまる（テストで固定）。`findSamePaperPairs` も年の離れた組を見ないので、警告も出なかった。
- **規則 `reprint-all-authors-v1`**: 年の差が 1 年を超える組だけを見て、年の代わりにほかの条件を厳しくする。正規化した題名が完全に同じで 3 語・20 文字以上（`+` と `#` の違いは別の題名）。著者が 2 人以上で、全員が同じ順に姓名で一致する（頭文字だけは不可。ノードに残る 5 人でなく、取得した全員で比べる）。両方の年が分かる。arXiv id は片方だけ。出版社の DOI は 2 つあわせて多くて 1 つ。相手が 2 件以上なら何もまとめない。
- **残すのはいつも早い版**: ほかの規則は「先に入った記録」を残すが、年が 6 年違うと 2015〜2019 年の論文との前後が壊れる。BFS がノードを入れ終わってから、遅い版を早い版にまとめる。ID・題名・年・会議名・DOI・要旨は早い版のもの。引用数は大きい方（R2-36 と同じ考え方）。
- **辺は付け替えない**: 辺の根拠は両端の ID に結び付くので、遅い版の辺は消す。次の cross-node pass が引用する側の参考文献リストを読み直し、遅い版の ID への引用を、早い版への新しい辺として作る（#1085 の読み替え）。このとき説明文と照合には早い版の年と ID を使う。遅い版自身の参考文献（2015〜2018 年の論文）は、2014 年の論文が引用したことにはしない。
- **古典の論文の経路**: すでにあるノードの再掲は、候補に来ても足さない（ログに規則名）。この経路では、再掲だけを引用する論文の辺は作らない（#706 と同じ）。
  - **候補どうしの再掲**: 早い版と遅い版が両方とも候補のときは、引用する数に関係なく早い版を先に見て、早い版が入れば遅い版を足さない。早い版が話題の関門で外れたら、遅い版は今までどおり入る。著者は、この経路で入れた論文も全員を記録して比べる（ノードに残る 5 人だけだと、著者 6 人以上の再掲が 2 ノードになった）。まとめる規則は変えていない。
  - **限界**: 遅い版が BFS の時点ですでにノードのとき、後から候補に来た早い版は今までどおり足し、2 ノードになる（`findSamePaperPairs` が `reprint` として知らせる。ただしノードの著者は 5 人までなので、残った 5 人だけの一致で知らせる）。直すには、できたノードと辺を cross-node pass の後で入れ替える必要があり、まだしていない。候補の段階で足さなかった遅い版の引用数は、早い版に移さない。
  - **引用数の出所**: BFS でまとめるとき、引用数を遅い版から採ったら `citation_count_source` も遅い版のものにする（欄が無ければ OpenAlex）。
- **まとめない場合**: 遅い版が seed のとき（seed は消さない）。`findSamePaperPairs` の「知らせるだけ」に `reprint` として出る。止める側には入れない。
- **公開データ（2027-01-01、22 テーマ・1,188 ノード）**: 新しくまとまる組は GAN の 1 組だけ。リポジトリの取得キャッシュ（14,330 件、同じ題名の組 439）では 2 組で、どちらも arXiv 版と数年後の論文誌版（A Survey of Reinforcement Learning from Human Feedback、Unified algorithms for RL with Decision-Estimation Coefficients …）。出版社の DOI が 2 つの組（Learning without Forgetting）は変えていない。

### R2-80 の続き（#1085）まとめた記録の ID への引用を、残した論文につなぐ

- **起きていたこと**: cross-node pass は、参照先を「ノードの ID」か「4 語以上の題名の一致」（`resolve()`）でしか探さない。短い題名の規則と版違いの規則でまとめた記録の ID は、どちらにも当たらない。その ID だけを引用する論文の辺は落ちる。公開しない練習の Object Detection では Fast R-CNN → YOLO9000 が落ちた。
- **直し方**: `BFSResult.versionMerges`（`meta.version_merges` の元）を cross-node pass と、古典の論文の参照を読む 2 回目の walk に渡し、`merged` の ID を `survivor` に読み替える。`resolve()` は変えない。題名で新しく同一と判断することは無く、読み替えるのは同じ build がすでに錨を確かめてまとめた組だけ。
- **つながない場合**: 残った論文がグラフに無い。逆向きの辺がすでにある。残った論文の年が引用する側より新しい（S2・Crossref の参照リストと同じ守り）。
- **影響（OpenAlex の `cites:` で、公開中のノードについて数えた）**: `version_merges` があるのは公開中の 16 テーマのうち 3 つ。次に作り直して同じ組がまとまれば、引用の辺が Knowledge Distillation で 14 本（547 本中）、Neural Radiance Fields で 2 本、Prompt Tuning で 2 本増える見込み。ほかの 13 テーマ（監査済みの 4 つを含む）は記録が無く、この読み替えは動かない。
- **副作用**: 辺が増えるので、つながりの数を見る後段の検査（弱い入り口、影響の小さい葉）で残るノードが増えることがある。しきい値は変えていない。
- **見る順番（#1089）**: 読み替えは、直接の引用（題名の一致と S2・Crossref の参照リストを含む）を全部見た後にまとめて行う。前は論文を見る順に行っていたので、同じ年の 2 本が互いに引用し、片方だけがまとめた ID への引用のとき、先に見た側によって直接の引用が負けることがあった。今は直接の引用から出た辺がいつも勝つ（直接の引用が分類で辺にならなかった組では、前と同じく読み替えの引用から辺を作る）。両方とも読み替えの引用なら両方を足し、2 本の直接の引用と同じく `dropReversedEdges` が 1 本を残す。1 本の論文が同じ論文の複数のまとめた ID を引用するときは、ID の順で最初の記録を使う。関係の分類規則と公開の基準は変えていない。S2 の参照リストどうしの同じ年の相互引用は、この変更の対象外。
  - **順番で結果が変わり得る残り**: 上の対象外は S2 の参照リストどうしに限らない。同じ年の相互引用で、片方が S2・Crossref の参照リストから、もう片方が OpenAlex の直接の引用から出る組も同じ。OpenAlex 側を先に読むと直接の引用の辺だけになり、リスト側を先に読むと両向きができて `dropReversedEdges` が 1 本を選ぶので、残る向きが変わり得る。
  - **葉の剪定との順**: `pruneLowImpactLeaves` は `dropReversedEdges` より前に走る。両向きを足した組（読み替えの引用 2 本でも直接の引用 2 本でも）は両方が「引用されている」と数えられ、後で 1 本になっても、影響の小さい葉が残ることがある。テストは `orderSwaps1089.test.ts`。

### R2-81（#715）基礎文献リスト由来の extends を「基礎文献として引用」と別表示する（表示のみ・web）

オーナー承認（12/11）: 基礎文献許可リスト由来の `extends` は「手法の発展」と表示せず **「基礎文献として引用（手法の発展かは未確認）」** と別表示する。パイプライン・公開データ・監査フィクスチャのバイトは変更しない（web の表示のみ）。実装は PR #716（ブランチ `feat/715-foundational-cite-display`。マージはオーナー判断）。**Opus レビュー（PR #716）を受けて改訂**: (a) タイムラインのラベル defect 修正、(b) **監査済みコレクションは豁免**、(c) 本流の重みを 2.5 に、(d) フィルタチップのサブカウント、(e) 根拠文言の上書き、(f) 凡例の破線視認、(g) カタログ/系譜位置の潜在過剰主張修正。

- **マーカー（調査）**: `provenance.classification.method === "foundational_allowlist"` で一意に判定できる（`classify/classify.ts::foundationalAncestorEdge` が S2 引用文で判定できなかったペアにだけ出す。evidence.kind は `citation-metadata` で引用文のハッシュではない）。web の `core.ts` METHODS は既に検証済み。該当辺はすべて `extends` で `citation` / `s2_signal` を持たない。
- **監査済み豁免（改訂の核心）**: ヘッジは `isFoundationalCite(e) && !audited` のときだけ適用する。監査済み tier は既に全ての強い関係を人が correct と判定済み（`buildLineageQuality` は誤った強い関係で fail する）なので、監査済みコレクションは改訂前の表示を維持する: plain「拡張」（`edgeRelationLabelJa`）、根拠パネルは「人が確認済み」注記（`AUDITED_RELATION_NOTE`）、判定方法欄は引き続き「基礎文献リスト」（パイプラインの事実）。`countStrongRelations` / 隣接 kind / 経路 strongCount・コスト / 本流以外の表示面はすべて audited を受け取り、監査済みでは基礎文献由来を通常の extends として扱う。**当初の「オーナー承認（12/11）が監査済みテーマのヘッジ表示まで含んでいた」という主張は撤回する**（承認は未監査コレクションの別表示に対するもの。監査済みのヘッジはオーナー判断を経ていない）。実測: vision-transformer（監査済み）の 2 本は「拡張」のまま（live 確認済み・`data-foundational-cite` 0・凡例行なし・チップサブカウントなし）。
- **実測（公開 16 テーマ）**: 合計 23 本 / 4 テーマ — knowledge-distillation 11（extends 12 中。全て Hinton 2015 → X）、diffusion-models 7（全て DDPM → X）、state-space-models 3（全て Mamba → X）、vision-transformer 2（ViT → Shift-ViT / Swin V2。**監査済み・豁免**）。他 12 テーマ（監査済み flash-attention / graph-neural-network / mixture-of-experts を含む）と全会議版は 0 本。ViT の 2 本は 10/11 の人間監査で correct 判定済み（11/01 の gold 読みでは `rule_based`＝引用文の証拠なし）。
- **gold set の精度 split**: `strong-edge-gold-v1.json` 121 件中 `rule_based` 9 本（diffusion 7 + ViT 2）は引用文がなく採点対象外。引用文つき 112 本: correct 84 / wrong 19 / unclear 9。初回読み（11/01、93 本）は 72 correct / 5 wrong / 7 unclear / 9 rule_based で判定済み精度 72/77 = 93.5%。gold set は既に基礎文献規則由来を別クラスとして扱っており、本表示変更はその分類と整合する。KD の 11 本（12/11 再生成）は gold 未収録。
- **表示（web のみ・未監査）**: 新ヘルパー `lib/lineage/foundational.ts`（`isFoundationalCite` / `edgeRelationLabelJa(edge, audited)` / `foundationalRationaleOverride` / `countStrongRelations(edges, audited)` / ラベル・注記・凡例の日本語定数）。線は細く（1.2）・薄く（0.58。初版 0.5 からやや上げ、破線が読めるように。confirmed extends 0.9 より下）・短い破線「2 3」（`FOUNDATIONAL_DASH`・**butt キャップ**。上向き/横向きの「5 4」とは R2-79 と同じ方式で交互に混ぜ、色を唯一の手がかりにしない）。選択/経路の強調は従来どおり視認可能。本流に乗った場合も細め（2.5 / 0.85）。ラベルは辺 tooltip・aria-label・根拠パネル（見出し「関係の根拠: …」+ 注記 `data-relation-note="foundational"`）・テーマ/会議の関係一覧・会議グラフ tooltip・CSV の relation_ja・誤り報告 Issue 本文・**年×被引用タイムライン**に適用。凡例（ReadingGuide）は該当テーマにだけ「緑の短い破線」の行を出す（**butt キャップ**で破線を視認可能に）。
- **根拠文言の上書き（未監査のみ・改訂）**: 基礎文献由来辺の rationale は規則の過剰主張（「…拡張関係で残している（基礎文献リストに基づく規則）」）を含むため、tooltip・aria-label・根拠パネル（summary）・関係一覧・タイムライン title・会議グラフで `foundationalRationaleOverride` により **「「X」は分野の基礎文献「Y」を引用しています（参考文献リストで確認）。手法を発展させたかは確かめていません。」** に置き換える（X=引用する側＝`dst` の題名、Y=引用される基礎文献＝`src` の題名。辺の向きは `src`=被引用・旧、`dst`=引用・新）。監査済みは上書きしない（人が確認済みの根拠をそのまま表示）。CSV の rationale 列はデータのまま（export は表示ではなくデータ書き出し）。
- **強い関係のカウントから除外（未監査のみ）**: テーマ見出しの few-relations 注記（`countStrongRelations(edges, audited)`。拡張・置換・対立・後継から基礎文献由来を除く。KD は 14 → 3。監査済みは数える）、2 論文経路の「強い関係 X 本」（`strongCount`。基礎文献由来は「基礎文献として引用 Z 本」と別掲）、経路コスト（参照と同じ 2 本分）、土台/発展リストは第 3 の kind `foundational`（強い関係の間接辿りには使わない・muted 表示）。`priorDerivative` / `shortestLineagePath` は `audited` 引数を取り、監査済みでは基礎文献由来を strong として辿る・数える。
- **本流の重み 2.5（改訂）**: 初版は参照並み（1）に減点したが、これだと KD の本流が背骨から外れる（実測: Hinton → Unifying distillation → Deep Mutual Learning → … の 12 本）。**後継並み 2.5**（`FOUNDATIONAL_MAIN_PATH_WEIGHT`。confirmed extends 3 より下・参照 1 より上）に戻すと KD の本流は **Hinton → A Gift from KD → Born Again → On-the-Fly Native Ensemble → Similarity-Preserving → CRD → Knowledge Review → DKD → Class Attention Transfer → Logit Standardization → Refined Logits** の 11 本（改訂前＝pre-PR と同一）。Diffusion / SSM / ViT の本流は 1・2.5・3 のいずれでも不変（実測。fixture テストで「provenance を剥がした＝重み 3 の経路」と一致することを固定）。この重みは tier に依存しない（経路コストの heuristic であって信頼主張ではない）。KD 実データ fixture（`test/lineage/fixtures/kd-main-path-r715.json`・74 ノード 547 辺）で本流を固定。
- **関係フィルタチップのサブカウント（改訂・未監査のみ）**: 基礎文献由来辺があるとき extends チップに内訳「拡張（候補） 12（うち基礎文献として引用 11）」を表示（小さい文字 + title 属性。375px でチップ幅 260px・パネル 343px に収まり横溢れなしを live 確認）。relation 別件数（フィルタ意味論）は維持。監査済みはサブカウントなし。
- **潜在過剰主張の修正（改訂）**: カタログ「系譜での位置」`catalog-theme-position.tsx` の `breakdown()` は tier を尊重（監査済み plain・未監査 候補）し、未監査の基礎文献由来は「基礎文献として引用」バケットで表示（`拡張（候補）` に数えない）。`theme-position.ts` の `strongDerivative` は `isFoundationalCite(e) && !audited` を除外（`PositionEdge` に provenance を追加・`foundationalDerivedCount` / `foundationalPriorCount` を追加）。会議グラフ `graph-canvas.tsx` / 会議関係一覧 `relation-list.tsx` も根拠上書きを通す（会議版に基礎文献由来辺は 0 本だが防御的に配線）。
- **タイムライン defect 修正（改訂）**: `ThemeTimeline.tsx` が `relationLabelJa(e.relation, audited)`（relation のみ）を使っていたのを `edgeRelationLabelJa(e, audited)`（辺対応）に修正し、基礎文献由来辺に hedged stroke（細く・薄く・短い破線・butt キャップ・`data-foundational-cite`）と根拠上書きを適用。テストで固定。
- **表示面の体系監査（改訂 2）**: Opus 再レビューが 2 回続けて「見落とした面」（1 回目タイムライン、2 回目 novelty モード）で不合格だったため、`apps/web` で relation を読む全ファイル（`"extends"`・`RELATION_LABEL_JA`・`relationLabelFor`・`isStrongRelation`・`GENEALOGY`・関係色の表・本流の重み）を grep で洗い出し、表（PR #716 本文）で分類した。修正: (1) novelty モード（カード色 `computeModeData` と並び順 `scoreForMode`）が未監査の基礎文献由来を「漸進的」に数えていた → `audited` を渡して数えない。KD fixture では該当 11 本の引用先のうち 10 本が中立、1 本は対立 1 本が残り破壊的になる。監査済み ViT は改訂前と一致。並べ方の説明に「基礎文献として引用の線は数えません」を追記（未監査かつ該当辺ありのときだけ）。(2) 2 論文経路の各段の文言を、基礎文献由来では「…を引用」に。(3) 会議版グラフの線上ラベル（「拡張」→「引用」）・線（細く・薄く・短い破線）・凡例行・関係一覧バッジ（破線枠）。会議版の該当辺は 0 本だが防御的に配線しテストで固定。(4) カタログ系譜位置のコンポーネント側 `&& !audited` ガードのテスト。ヘッジ不要と判断した面: 関係フィルタチップ（relation 種別＝フィルタ意味論）、how-it-works（種別の説明）、会議の焦点ツリー配置 `layout/tree.ts`（`_rel` は描画しない）、描画順 `edgeLayer`（重なり順だけ）、v2 Focus View（`lineage-pilot-index-v1.json` が 0 件で表示対象なし。公開時に再検討）。
- **契約テスト（再発防止）**: `test/lineage/foundational-surface-contract.test.ts` が relation を読む全ファイルを種別つきで列挙し、未分類の新ファイル・古い登録・ヘルパー未 import の表示面・ヘルパー外での `=== "extends"` を fail にする。
- **変えないもの**: how-it-works ページ（視覚スナップショット固定。既存の「基礎文献リスト」言及はパイプラインの事実として正しい）。`s2_signal` / citation-function の表示ゲートは不変（基礎文献由来辺は extends なので citation look は付かない）。CSV の relation_ja は表示変更（未監査ヘッジ・監査済み plain「拡張」）で export-visible（CHANGELOG に明記）。
- **テスト**: `apps/web/test/lineage/foundational-cite-display.test.tsx`（44 件。ヘルパー・線 style・破線の両立・本流重み 2.5・KD 実データ fixture・diffusion/SSM/ViT 不変・土台/発展 kind（未監査/監査済み）・経路コスト/strongCount・根拠パネル（未監査/監査済み豁免）・関係一覧（テーマ/会議）・凡例の条件表示 + butt キャップ・LineageTree の描画/aria/チップサブカウント/監査済み豁免・ThemeTimeline（未監査/監査済み）・PaperNeighborsPanel 経路サマリ・ThemesClient/PublicationNotice 配線（未監査 0 件注記/監査済み注記なし）・カタログ系譜位置・CSV・誤り報告）。GREEN 44/44。改訂 2 で `foundational-surfaces-r716.test.tsx` 17 件と契約テスト 7 件を追加し、web 全体 132 ファイル 1,410 件 GREEN・`pnpm -r typecheck` GREEN・root biome errors-only GREEN・`next build` GREEN。

### R2-82（#778・#807）作り直しによる家系図の揺れを無くす: S2 の intents を重複のない昇順に固定する

段階 1 の受け入れ条件 (4)（Pacer on/off、同じ日・同じキャッシュ、#742・#755）の測定で、**Pacer と関係なく、同じ条件の作り直しどうしでも `lineage.json` が `generated_at` 以外で揺れる**ことが分かった（#778。Pacer on と on でも起きる）。原因の (1) が Semantic Scholar の `intents` の並び順で、PR #807（ブランチ `fix/778-canonical-intents`、2026-12-20 12:55 JST にマージ）で直した。(2) と残りの揺れは #810 に引き継いだ。この節は記録だけで、関係の判定・公開基準を変える提案ではない。

- **何が起きていたか（#778 の観測）**: flash-attention で、引用側 Ring Attention（`openalex:W4387356039`）の S2 の references を毎回 live で取っていて（warm でも `citing fetched=16`、キャッシュ `upstream-fetch-cache-v1-48715437847-1` が古い）、S2 は同じ引用の `intents` を**毎回違う順**で返す。3 回の作り直しで 3 通り（`["methodology","result","background"]` / `["result","background","methodology"]` / `["result","methodology","background"]`）。その結果、`generated_at` 以外の 2 か所が揺れた: `edges[*].citation.intents` の並びと、intents を hash の入力に含む heuristic 辺の `provenance.evidence.sha256`（`heuristicEvidenceInput`、`theme/edges.ts`。W4226001818→W4387356039 と W7133227460→W4387356039 の 2 本）。関係のラベル・確信度・引用文の sha は同じだった。
- **何を変えたか**: `canonicalIntents`（文字列化 → 重複を除く → 昇順。`null` と `[]` は区別する。OpenAlex で展開した論文は S2 の intents が無く、intents の無い S2 の reference は空配列で、どちらも hash に入り書き出されるため）を `classify/citationFunction.ts` に置き、次の 3 か所で使う。新しいファイルは作らない（drift-set の閉包は変わらない）。
  1. **取り込み**: `shared/fetchRelated.ts`、`theme/s2Expansion.ts`（`s2EdgeToPaper`・`mergeMapped`・descendants）、`theme/s2Citations.ts` の保存する pair、`conference/editionLineage.ts`。Issue の根拠に挙がっていなかった `s2Citations.ts`（`citing fetched=…` の経路。`citation.intents` の実質的な源）と `s2Expansion.ts` の 2 か所も同じく取り込みなので対象にした
  2. **出力**: `knownIntents`（`citation.intents` の書き出し元）を昇順にする
  3. **hash の入力**: テーマ版 `theme/edges.ts` と会議版 `conference/buildLineage.ts` の `heuristicEvidenceInput` で intents を固定してから hash に入れる
- **変えないもの**: 関係のラベル・確信度・引用文・LLM のプロンプトと分類キャッシュの鍵。分類はどれも intents を Set として読む（`classify/classify.ts` の `INTENT_RELATION_MAP` の走査、`classify/apiRelations.ts` の `new Set(...)`）ので、直すのは並びだけ。LLM のプロンプト（`lineage/llm/*`）と contract に `_intents` は無い。キャッシュの版（`s2-references-cache-v1` など）も変えていない（キャッシュ済みの記録は並びが古いまま → 読む側の `knownIntents`・`heuristicEvidenceInput` で固定される。新規に取得する分は取り込みで固定される。`s2_references.json` にこれから書く pair の `i` は昇順になる。鍵は変わらない）。
- **Part B（#778 の (2) の準備）**: `theme/bfs.ts` の ancestors の BFS で、1 回の展開ごとに「追加した paperId」と「除いた paperId と落ちた段階」（`no-gate-text` / `off-topic` / `folded-or-repeat` / `gate` / `width`）を info ログ 1 行（`ancestors expansion:`）で出す。規則は変えない。秘密・API キーは含まない。**原因の特定は PR #807 の範囲外**（次の作り直しでこの行を読む）。
- **公開中の lineage.json の測定**（PR #807 時点の origin/develop 7843218a。読むだけ・集計スクリプトはリポジトリに入れていない）:

| 対象 | ファイル | 辺 | `citation.intents` を持つ辺 | 辞書順でない辺 | 辞書順でないスラッグ |
|---|:--:|:--:|:--:|:--:|---|
| テーマ | 16 | 4,604 | 1,650（うち空配列 441） | **249** | **5** |
| 会議 | 11 | 3,860 | 0 | 0 | — |

  - 辞書順でない 249 辺の内訳: `knowledge-distillation` 77・`neural-radiance-fields` 63・`prompt-tuning` 50・`state-space-models` 32・`semantic-segmentation` 27。関係は `baseline_only` 245・`contrasts` 3・`extends` 1。重複を含む辺は 0。
  - **監査済み 4 テーマ**（`flash-attention`・`graph-neural-network`・`mixture-of-experts`・`vision-transformer`）に intents を持つ辺は **0**（根拠は `citation.intents` を持つ辺だけ。heuristic 辺の sha の入力になる `fetchRelated` キャッシュの `_intents` は公開されていないので、そこは測っていない。監査済みテーマは作り直さないので実害は無い）。
  - 会議版は `citation` を出さないので公開データは変わらない（会議版は evidence sha の入力の固定だけ）。
  - **前後**: 公開中で辞書順でない辺は 249 → 0（下の確認 2）。PR #807 はコードだけ（データの再生成・dispatch はしていない）なので、公開データ自身は次の作り直しで変わる。
- **ラベルが変わらないことの確認**:
  1. `replay_strong_edges.ts` を base（origin/develop）と枝の両方で回して出力を比較: **バイト単位で同一**。強い辺 146 本（会議 8・テーマ 16）、ラベルの変化 **0 本**。
  2. 公開中の 16 テーマの intents を持つ 1,650 辺で、intents の**全順列** × `isInfluential` 3 通り × `contexts` 2 通り = 13,524 回、`classifyS2Pair` を固定順で呼んだ基準と比べ、relation / rule / confidence / evidence / contrast が違ったもの **0 件**。`citationDetailFor` の出力（citation 全体）が違ったもの **0 件**。辞書順でない辺は 249 → 0。
- **テスト（RED → GREEN）**: 10 件を追加（`edges.test.ts` 5・`citationFunction.test.ts` 4・`bfs.test.ts` 1）。RED は 9 件中 7 件が落ちた（`canonicalIntents` が無い / `knownIntents` が S2 の並びのまま / `citationDetailFor` の `intents` の並びが違う / `heuristicEvidenceInput` の並びが違う / 重複が残る / `classificationProvenance` の sha が 3 通り）。もともと正しかった 2 件（`null`・なし・空の区別、`deriveRelationHeuristic` のラベル）は固定として通過した。Part B は 1 件が落ちた（ログ行が無い）。GREEN ですべて通過。並びが違っても sha・`knownIntents`・ラベルが同じ、重複は 1 つにまとまる、`null` は `null` のまま、を確かめている。テストの期待値を 1 つ直した（`classifyS2Pair` の rule は rule set v3 が `result` を先に見るので `intent_result`。実装ではなくテストの誤りで、並びで結果が変わらないことの確認には影響しない）。
- **ゲート**（最終 head 3f3ec197）: biome error 0（1,150 ファイル）/ pipeline typecheck 0 errors / `test/lineage` + `driftSet.test.ts` = 162 ファイル・2,134 passed・skip 0 / `replay_strong_edges.ts` は base と byte-identical。gold fixture の更新なし。マージ後の develop の `tests`（50578059280）と `data-audit`（50578059329）は success。
- **レビュー**（PR #807 のコメント。GLM 1 回 → Opus 1 回。いずれも読み取り専用）: GLM（glm-5.4）**PASS**（重大 0・軽微 6）、Opus（claude-opus-5-5、reasoning high）**PASS**（重大 0・軽微 5）。対応したこと: 内訳の誤り（knowledge-distillation は 77）と「変わる範囲」の記述を PR 本文と CHANGELOG で直した。重複辺の勝者（`pickEdgeWinner`）が 1 回だけ入れ替わり得ることと、監査済みテーマについて言い過ぎていた一文も直した。`theme/bfs.ts` のローカル関数 `keep` を `noteDrop` に改名（`admitList` の仮引数と同名だった。動作は変わらない）。
- **公開データが次の作り直しで変わる範囲**: `citation.intents` の並び（最大 249 辺）と、intents を読む heuristic 辺の `provenance.evidence.sha256` だけ。ラベル・確信度・引用文・ノード・辺の数は変わらない。付随して、同じ src・dst・rel の重複辺から `theme/build.ts` の `pickEdgeWinner` が選ぶ勝者が 1 回だけ入れ替わり得る（比較に evidence sha が入るため。confidence と classification が同じ重複同士だけで、見える差は sha だけ。以後は決まった勝者になる）。
- **残り（#810 に引き継いだもの）**:
  - (a) `s2_context_rule` 辺と `arxiv_html` 辺の evidence sha（`theme/s2Relations.ts` の `s2EvidenceSha`・`arxivHtmlStrongEdge`）は、キャッシュに保存された intents の並びをそのまま hash に入れるので、PR #807 では触っていない。新しく取得する pair は取り込み（`compact`）で昇順になるので、毎回 live で取る経路はこれで安定する。古い並びでキャッシュ済みの pair は、**再取得された後に 1 回だけ** sha が変わり得る（改正前は再取得のたびに変わっていた）。公開中の `s2_references.json` で非辞書順の pair は 375（空でない 1,795 のうち）、それに乗る公開中の `s2_context_rule` 辺は 312（うち監査済みテーマで 49。監査済み 4 テーマは 2026-10-11 以降作り直されていないので、作り直さなければ変わらない）。ここまで完全に固定するか（sha が変わる辺が 312 に増え、会議版の `s2_context_rule` 辺 3,698 本にも及ぶ）は **オーナー判断**（監査済み 49 辺の sha が変わるため）。Opus の判定は「繰り返しの揺れではなく 1 回きりの移行なので #807 には含めない」。この節は固定を提案するものではない。
  - (b) ancestors の段のノード数の 1 差（#778 の (2)。mixture-of-experts の `meta.completeness.expansions_attempted` 13 / 12。on の 1 回だけ ancestors の段で 1 ノード多く、そのノードは後で落ちて最終のノード・辺は同じ）の原因は未着手。次の作り直しの `ancestors expansion:` の行で特定する。
  - `pickEdgeWinner` の勝者の入れ替わりが 1 回で止まることの確認。
- **`contexts` の並びの測定**（#810 の最初の確認事項。2026-12-20 19:09〜19:11 JST、読むだけ。**1 論文・2 回・API キーなしの範囲**）: `s2EvidenceSha` が contexts の側でも繰り返し揺れるなら、という前提を確かめるために、同じ論文の references を間隔を置いて 2 回取って比べた。対象は Generating Long Sequences with Sparse Transformers（arXiv `1904.10509`。テーマ flash-attention の `s2_context_rule` 辺 7 本の引用元で、テーマ内で最多）。`GET /graph/v1/paper/arXiv:1904.10509/references?fields=paperId,contexts,intents&limit=100`（API キーなしの共有枠）。1 回目 19:09:50 JST、2 回目 19:11:10 JST（間隔 80 秒）。どちらも 200（30 件、18,966 バイト）。

| 項目 | `contexts` | `intents` |
|---|---|---|
| 両方に値がある reference | 30 | 30 |
| (a) 並びまで一致 | **30 / 30** | 25 / 30 |
| (b) 集合は同じで並びだけ違う | **0** | **5** |
| (c) 集合自体が違う | 0 | 0 |

  - references 自体の並び（`data` の順）は 2 回とも同じ。2 つの応答はバイト一致せず、**差分は `intents` の並びだけ**（`intents` を並べ替えれば 2 つの応答は完全に一致）。
  - 並びを検出できた範囲: `contexts` は 2 要素以上の 14 件（1 要素の 15 件は検出不可）。`intents` は 2 要素の 5 件すべて（5 件とも `["methodology", "background"]` ↔ `["background", "methodology"]` の同じ入れ替わり）。
  - **読めること**: `contexts` の並びはこの 2 回では揺れなかった。`s2EvidenceSha` が contexts の側で繰り返し揺れるという観測は、**1 論文・2 回では得られなかった**。`intents` は #778 の観測どおり揺れ、`canonicalIntents` が必要なことが裏付けられた。
  - **未確認**: 複数論文・複数回・日をまたぐ間隔、本番の要求（fields が多い、limit 1000）で並びが同じか。S2 への要求は 4 回（paperId の解決が 429、未対応の fields で 400 が 1 回ずつ。この作業の上限の 4 回）。
- **`compact` の回帰テスト**（#810、PR #825。2026-12-21 00:13 JST にマージ、merge `3bb573d7`）: `s2Citations.test.ts` に 1 件（+27 行。対象ファイルは 20 → 21 件）。S2 の references が返す `intents` を `["methodology", "background"]` / 逆順 / 重複ありの 3 通りに変えたとき、`lookup` の戻り値 `signals.intents` とキャッシュファイル（`s2_references.json`）に保存される pair の `i` が、3 つとも同じ `["background", "methodology"]`（重複のない昇順）になることを `toEqual` で見る。外部 API は呼ばない。`compact()` の `canonicalIntents(strings(ref.intents))` を `strings(ref.intents)` に戻すと追加した 1 件だけが落ちることを確認（既存テストだけでは並びの固定を検出できなかった）。GLM レビュー PASS（重大 0・軽微 0）→ Opus レビュー PASS（重大 0）。マージ後の develop の `tests` は success（run 50642339400）。実装と公開データは変えていない。
- **対象外・留意点**: 取り込み側（`compact`・`s2EdgeToPaper`・`mergeMapped`・`fetchRelated`・`intentRecordOf`）の並びを直接確かめるテストは PR #807 では足していない（出力と hash の側で固定され、実害は無い。`compact` は PR #825 で足した）。design 57 のオフライン記録（HTTP の capture）は S2 の返した生の応答を保存するので並びは記録のとおり（この変更は記録を読んだ後の処理で並びを固定する）。`lineage/eval/apiRelationsCli.ts`（eval 用。公開データに出ない）と `s2Relations.ts` の `PairSignals` の組み立ては変えていない。差分に workflow・`CLAUDE.md`・`data/config/lineage-audit-fixtures-v1.json` は無い。

### R2-83（#721・PR #737）v2 Focus View で基礎文献由来の extends を控えめに表示する（表示のみ・web）

R2-81（#715・PR #716）で v1（ツリー表示）に入れた「基礎文献リスト由来の `extends` を『基礎文献として引用（手法の発展かは未確認）』と別表示する」規則を、v2 Focus View にも広げたもの（#716 の残り）。R2-81 の時点では v2 Focus View は「ヘッジ不要と判断した面」に挙げていた（`lineage-pilot-index-v1.json` が 0 件で表示対象なし。公開時に再検討）。実装は PR #737（ブランチ `feat/721-v2-foundational-cite`。8 ファイル、すべて `apps/web`）。この節は PR #737 の本文からの記録で、関係の判定・公開基準を変える提案ではない。

- **何を変えたか（PR #737 本文の「変更内容」の転記）**:
  1. v2 Focus View（ClaimList・GraphView）で、手法が `foundational_allowlist` の extends かつ人手検証でない（`trust_tier` が verified でない）claim を #716 と同じく「基礎文献として引用（手法の発展かは未確認）」、短い破線、細く薄い線で表示し、根拠文を参考文献リスト表現に置き換える
  2. 人手検証済み（verified）は従来どおり。関係ラベル・decision・`trust_tier`・公開基準の判定は無変更（表示のみ）
  3. how-it-works に 1 文追加
  4. v1 の規則は `lib/lineage/foundational.ts` を再利用（`lib/lineage/v2/foundational.ts` が薄い橋渡し）。surface contract を更新
  5. 主経路の重み 2.5 は v2 に主経路が無いため対象外
- **差分（8 ファイル。`apps/web` のみ）**: `app/how-it-works/page.tsx`、`components/lineage/focus/ClaimList.tsx`・`GraphView.tsx`・`InspectorDialog.tsx`・`focus.module.css`、新規 `lib/lineage/v2/foundational.ts`、新規 `test/lineage/focus/foundational-v2.test.tsx`、`test/lineage/foundational-surface-contract.test.ts`（更新）
- **確認（PR #737 本文の転記）**: 新規 `test/lineage/focus/foundational-v2.test.tsx`（実装前は module 不在で RED → GREEN）。biome error 0、web tsc エラー 0、`test/lineage` と how-it-works の vitest 31 files / 414 tests 全通過。`data/published` の差分 0
- **マージ**: 2026-12-15 21:15 JST（`2026-12-15T12:15:59Z`）、merge `2c994591`
- **CHANGELOG**: #737 の項目は無い（PR #737 は CHANGELOG を変えていない。#721 の言及も無い）。ここに記録する
- **残り・留意点**: (1) R2-81 で導入した v1 の契約テスト `test/lineage/foundational-surface-contract.test.ts`（relation を読む全ファイルを種別つきで列挙し、未分類の新ファイルを fail にする）を、v2 用に更新した（PR #737 の差分は +4 / −2）。(2) v2 Focus View の表示対象は `data/published/lineage-pilot-index-v1.json` が 0 件（2026-12-21 に確認）で、公開時に再検討することは R2-81 の記述どおり

### R2-84（#533・PR #738）S2 展開キャッシュに有効期限 30 日を付ける

#533 の指摘（取得キャッシュ `s2expand_*` / `s2seedrefs_*` に有効期限がなく、新しい引用元論文を拾いにくい）を直した。実装は PR #738（ブランチ `fix/533-s2-cache-ttl`。4 ファイル）。CHANGELOG に `### Fixed — S2 展開キャッシュに有効期限 30 日（#533）` がある。この節は PR #738 の本文と CHANGELOG からの記録で、関係の判定・公開基準を変える提案ではない。

- **何を変えたか（PR #738 本文・CHANGELOG の転記）**:
  1. `s2expand_*` / `s2seedrefs_*` / `s2descsearch_*` に `saved_at`（epoch ms）を付け、30 日超は取り直す（`S2Expansion.readFresh`）。版 `s2-expansion-cache-v1` は不変。`saved_at` は S2 展開の書き手だけが付けるので、他のキャッシュのバイトは変わらない
  2. `saved_at` 無しの既存分は、読んだ時刻を書き戻して再利用（全消しを避ける。そこから 30 日）。全消しにすると全テーマが同時に冷えて S2 の 429 で不完全になる回を作るため。方針は #533 のコメントに記載
  3. 取り直しが失敗しても古い分は上書きしない。`expansion sources:` の行に `expired=` `legacy reused=` を追加
  4. 公開基準・関係判定・`data/` は変更なし
- **差分（4 ファイル）**: `apps/pipeline/src/lineage/theme/s2Expansion.ts`・`versionedCache.ts`、`apps/pipeline/test/lineage/theme/s2Expansion.test.ts`、`CHANGELOG.md`
- **確認（PR #738 本文の転記）**: RED → GREEN: `S2Expansion cache TTL (#533)` 6 件（旧実装で 6 件失敗、実装後 27/27）。既存 assert の変更なし。biome error 0、`pnpm -r typecheck` 0、`test/lineage test/workflows test/system` 192 ファイル 2657 件通過。`git diff origin/develop -- data` は空
- **マージ**: 2026-12-15 23:29 JST（`2026-12-15T14:29:34Z`）、merge `c11332c5`
- **CHANGELOG**: `### Fixed — S2 展開キャッシュに有効期限 30 日（#533）` にある（上記 1〜4 と同じ内容）
- **R2-82（#778・#807・#810）との関係**: 別の変更。R2-82 は S2 の `intents` の並びの固定、こちらはキャッシュの鮮度（有効期限）。キャッシュの鍵と版は変えていない
- **残り・留意点**: PR #738 の本文と CHANGELOG に残作業の記述は無い

### R2-85（#1085）別の論文の長い名前を、引用先の名前と数えない

- **起きていたこと**: 公開しない練習の Object Detection で R-CNN → RetinaNet が `extends` になった。根拠の文は「faster and more accurate results can now be obtained by a variant of Faster R-CNN from [39]」。RetinaNet は引用先を「R-CNN [11]」と呼ぶので、`contextMethodNames` が「r-cnn」を引用先の名前に加える。規則はその名前を「Faster R-CNN」の中に見つけ、「a variant of」が R-CNN に掛かると読んだ。S2 の引用文 15 件で再現した。
- **規則**: 引用先の名前の直前に大文字で始まる語が付き、その長い名前の直後に、引用先の番号を含まない番号がある（「Faster R-CNN [3]」「Mask R-CNN [5]」）とき、その長い名前は別の論文のものとする（`otherWorkNames`）。強い関係の手がかりは、それらを取り除いた文でも引用先に掛かっている時だけ数える。文頭の語、冠詞や「Original」などの語、引用先の題名に含まれる名前、引用先の番号でも書かれている名前は対象にしない。引用先の番号が分からなければ何もしない。
- **向き（#1092 で書き直し）**: 弱い関係を強くはしない。強い関係は外れるか、別の強い関係に変わる。誤った「対比」が消えて「発展」に変わる道は 2 つある: (1) 引用文に強い手がかりが無くなり、引用する側の要旨の「build on …」を読む、(2) 別の引用文の「While X …, our application of …」（R2-31）を止めていた対比が消える。どちらも `extendedInName1092.test.ts` で固定した。逆に、誤った「発展」が消えて「対比」に変わる道は 3 つある: (1) 手がかりがあった同じ文の「Unlike 引用先 …」、(2) 別の引用文の対比、(3) 引用する側の要旨の対比。R2-86 の「Extended」でも、別の引用文や要旨に対比があれば同じことが起きる。これらも同じテストで固定した（#1089）。#1087 の時点では弱い → 強いの道が 1 つ残っていた（「使っているだけ」と読めた文が、手がかりを失って対比の規則に落ちる）。R2-86 でふさいだ。
- **測定（古い規則と新しい規則を同じ入力で比べた）**: 公開中の引用文つきの強い関係 123 本（家系図 27 個、16 テーマを含む）で変化 0。`s2_references.json` の引用文つきの組のうち、引用先の題名が分かる 3,675 組（6,205 組中。強い関係 41）で変化 0。変わったのは RetinaNet の 2 組（R-CNN と Fast R-CNN。どちらも同じ誤った文）だけ。
- **残る限界**: 「(Ren et al., 2015)」のような著者と年の引用では働かない。FPN → Cascade R-CNN の `extends`（根拠の文は Faster R-CNN を広げる話で、FPN は [30, 23] の片方）は別の型で、この規則では直らない。

### R2-86（#1092）固有名詞の中の「Extended」を、「発展させた」と読まない

- **起きていたこと**: 公開しない練習の Federated Learning で LEAF → FedProx が `extends` になった。根拠の文は「We then study a more complex 62-class Federated Extended MNIST (Cohen et al., 2017; Caldas et al., 2018) (FEMNIST) dataset using the same model」。手がかりの `extended` は大文字と小文字を区別しないので、データセットの名前の一部を動詞と読んだ。
- **規則**（`citedTarget.ts::cueInsideName`）: 手がかりが「Extended」と書かれ、次の語も大文字で始まり、同じ文の中で前に語か列挙の項目（「MNIST [19], 」）があれば、名前の一部とみなして数えない。次は手がかりのまま残す: 文頭、番号や記号の直後、前の語が we / our / is / have / propose など、小さな語のほかがすべて大文字で始まる見出し、すべて大文字の文、小文字の extended。
- **ほかの語**: 「Improved」「Modified」は、それだけでは元から手がかりではない。「Generalized」（Generalized Advantage Estimation など）は同じ形だが、引用文の記録で名前として出るのは 2 か所で、誤ったラベルは 0 なので足さない。
- **向き**: 弱い関係を強くはしない。そのために、「使っているだけ」の判定（`usageReason` など）を、名前の規則で手がかりを外す前に行う（#1087 の規則も同じ）。強い関係どうしの入れ替わりは起き得る: 誤った「発展」が消え、別の引用文などに対比があれば「対比」になる（R2-85 の「向き」。#1089）。
- **測定（古い規則と新しい規則を同じ入力で比べた）**: 公開中の家系図 27 個（16 テーマと、そのうち監査済み 4 つを含む）の引用文つきの辺 5,092 本で変化 0。引用文の記録 6,205 組と arXiv HTML の記録 775 組で変化 0。練習の家系図 6 個（Federated Learning 2 回、GAN、NAS、Gaussian Splatting、Object Detection）では LEAF → FedProx だけが `baseline_only` に変わる。
- **広い確認**: 練習の 5 テーマの論文の参照の一覧を Semantic Scholar から取り、引用文のある 5,513 組を比べた。変わったのは FedProx の同じ文の 3 本（引用先は LEAF、EMNIST、LeCun et al. 1998）だけ。EMNIST を引用する論文を Semantic Scholar から取り（引用文のある 657 本）、比べた。`extends` 5 本が `baseline_only` に変わり、5 本とも「データセットとして使った」だけの文。弱い → 強いは 0。
- **残る限界**: 文頭と箇条書きの「• Extended MNIST (EMNIST) [20]: we use …」、小文字の「an extended MNIST」は `extends` のまま。FPN → Cascade R-CNN の `extends` と、NAS の Zoph & Le → Practical Neural Network Performance Prediction の `contrasts` は別の型で、変わらない。

### R2-87（#1123）「Unlike A, we … because … [B]」の B に、「対比」を付けない

- **起きていたこと**: 公開中の Image Super-Resolution で、Deep Back-Projection Networks → EDSR が `contrasts` になっている。根拠の文は「Unlike the original DenseNets, we avoid dropout and batch norm, … because they remove the range flexibility of the features [30]」。比べている相手は DenseNet で、EDSR（[30]）は理由の出典。対比の手がかりのすぐ後ろに引用が無いと、規則は文の終わりまで引用先を探し、[30] を相手と読んでいた。
- **規則**（`citedTarget.ts::contrastNamesOtherWork`）: 次がすべてそろう時だけ、その手がかりを引用先への対比と数えない。(1) 手がかりの直後が、引用の付かない手法の名前だけ（「the original DenseNets」「DenseNet and VGG」）で、「, we / our …」が続く。(2) その名前が引用先の名前ではなく、引用先の題名とも合わない（DenseNet と Densely、CARN と Cascading Residual Network のように合えば、引用先かもしれないとみなす）。(3) 引用が理由の後ろにある（because / since / as suggested in …）か、引用先が自分の手法名で別に出てくる（「as EDSR [30] does」）。(4) 相手の名前が主節にもう一度出てこない。
- **迷う時は今までどおり**: 「Unlike X, we use Y [30]」のように番号だけの時は、[30] が X 自身のこともあるので「対比」のまま。題名が分からない時、相手が「previous SISR methods」のような種類の時、名前の後ろが「, which …」の時、主語が we / our でない時も変えない。
- **向き**: この規則は「対比」を外すだけで、強い関係を足さない。ただし、誤った「対比」が消えて、要旨などの別の根拠から「発展」に変わることはある（R2-85 の「向き」と同じ。テストで固定）。**R2-90 で塞いだ**（外れた「対比」の代わりに「発展」は付けない）。
- **公開する線では、弱い → 強いが起こり得る（R2-90 で塞いだ）**: 端点がデータセット/ベンチマーク論文の組と、引用される側がサーベイの組は、`relationGuard.ts` が「対比」を「引用」（`baseline_only`）にする。この守りは引用文や要旨の根拠を持つ「発展」には掛からない。そのため、誤った「対比」のせいで「引用」になっていた組が、要旨の根拠で「発展」になり得る。下の「弱い → 強いは 0」は測った入力の範囲の結果で、規則の作りが保証するものではない（データセットの場合はテストで固定）。
- **測定（古い規則と新しい規則を同じ入力で比べた）**: 公開中の 20 テーマの辺 6,016 本（引用文つき 3,083 本）と学会の家系図の辺 3,860 本（同 2,679 本）で、変わるのは上の 1 本だけ。公開前の練習の版 18 個（3,094 本、同 1,693 本）でも同じ 1 本だけ。引用文の記録（Semantic Scholar 6,205 組、arXiv HTML 778 組）では 0。この範囲では、弱い → 強いは 0。
- **公開中の線**: `data/` は手で触らない。Image Super-Resolution を作り直すと直る。

### R2-88（#1122、★A）基礎文献の一覧の、広すぎる型を狭める

- **起きていたこと**: `lineage_foundational_allowlist.json` に、題名の先頭だけを見る型があった。`^Neural\s+Machine\s+Translation\b` は「Neural Machine Translation of Rare Words with Subword Units」にも当たり、公開しない練習の Neural Machine Translation で、引用文の無い線 1 本が「発展」になった。
- **変更**: 広すぎる 4 型と、同じ形の 5 型を題の全体に合わせた。`^DenseNet:` は消した（狙いの論文の題は「Densely Connected Convolutional Networks」で当たらず、別の論文にだけ当たる）。31 → 30 型。新しく当たる題は増やしていない（B 案は採らない）。
- **測定**: 公開中の 20 テーマでこの規則から出た 23 本は、すべて新しい型にも当たる。変わるのは練習の 1 本（Subword Units → Monolingual Data）だけ。一覧は幅の優先と「分野外の論文」の除外にも使うが、公開中の線の引用先で当たり方が変わる題は 0。作り直しでの影響は測っていない。
- **残る限界**: 「(Extended Abstract)」などが後ろに付いた題は当たらない。

### R2-89（#1123 の続き）データや評価だけの違いと、「できない」という断りに「対比」を付けない

- **起きていたこと**: (a) 公開中の Knowledge Graph Embedding で TransH → TransR が `contrasts`。根拠の文は「Since the freebase part of our data set is built by ourselves, different from the ones in (Wang et al. 2014), the evaluation results cannot be compared directly …」で、違うのはデータセットだけ。(b) 練習の Neural Architecture Search で、Neural Architecture Search with Reinforcement Learning → Practical Neural Network Performance Prediction が `contrasts`。根拠の文は「While we do not have the computational resources … to run the full experiment from Zoph et al. [25], we believe that this is a promising result …」で、実験ができないと断っているだけ。
- **規則 (a)**（`apiRelations.ts::onlyEvaluationDataDiffers`）: データセット・ベンチマーク・分割・評価の条件が「differs / different from」の主語で、比べる先も「the ones / those / that / the … data set」の時だけ。次のどれかがあれば「対比」のまま: 手法の名詞（model・loss・network など）、2 つ目の対比の手がかり、whereas / instead など、we の節、「結果は比べられない」以外の続きの節。training data は手法そのもののことがあるので、データに数えない。
- **規則 (b)**（`onlyInabilityStated`）: 文頭が「While / Whereas we do not have / lack / cannot …」で、できないことが「実験・評価・結果を run / reproduce / … する」ことで、主節が「we believe / think / expect / hope (that) this / these / our / the … result(s) など」だけの時。ほかの対比の手がかり、instead of など、続きに we / our があれば「対比」のまま。
- **規則 (c)**（`citedTarget.ts::contrastNamesOtherWork` の守り。#1125 のレビューの残り）: 「Unlike ByteNet, we … because … [11]」の [11] が ByteNet 自身の論文で、題に名前が無い時、引用先の要旨（無ければ TL;DR）に名前があれば「対比」のまま。#1128 は記述とテストだけで、これは扱っていなかった。要旨が手元に無い時は、今までどおり弱くなる。要旨が別の手法としてその名前を挙げている時も「対比」が残る（迷う時は残す）。
- **向き**: (a) と (b) で「対比」を外した組は、要旨から「発展」にはしない（要旨の対比は数える）。そのため、`relationGuard.ts` が弱くしていた組（データセット論文など）が強い線になることも無い。(c) は、R2-87 が外した「対比」を戻すだけ。
- **測定（同じ入力で、前の規則と比べた）**: 公開中の 21 テーマの辺 6,390 本（引用文つき 3,338 本）と学会の家系図の辺 3,860 本（同 2,679 本）で、変わるのは (a) の 1 本だけ。公開前の練習の版でも (a) と (b) の線だけ。引用文の記録（Semantic Scholar 6,626 組、arXiv HTML 817 組）では 0。弱い → 強いは 0。TransR と Practical Neural Network Performance Prediction の引用文を Semantic Scholar から取り直し、全部の文を使っても弱い線になることも確かめた。
- **残る限界**: 「Unlike [3], our test set …」のように手がかりが先に来る文、「Our results differ because …」のような結果だけの違いは「対比」のまま。
- **公開中の線**: `data/` は手で触らない。Knowledge Graph Embedding を作り直すと直る。

### R2-90（#1123 の残り）引用先が相手ではない「対比」・観察だけの違い・途中で切れる引用文

- **起きていたこと**: 公開中の NeurIPS 2025 で、(a) DAPO → RLPR（「In contrast to self-rewarding methods …, our approach … from the clip-high trick (Yu et al., 2025)」。相手は self-rewarding の手法で、DAPO は部品の出典）と、(b) DeepSeek-R1 → d1（「Unlike AR models like DeepSeek R1 [17], we observe no significant CoT length growth …」。違うのは観察した結果）が `contrasts`。(c) ICLR 2025 の V* → FOCUS は正しい「対比」だが、引用文を先頭から 240 字で切るので、末尾の「unlike the SEAL [38] technique」が見えない。
- **規則 (a)**（`apiRelations.ts::contrastPartyUncited`）: 2 つの印がそろう時だけ「対比」にしない。(1) 相手が、引用の無い「手法の種類」の複数形（「self-rewarding methods that …」）。(2) 引用先が、取り入れた部品の出典として出る（「from / using / following the clip-high trick (Yu et al., 2025)」のように、trick・loss・mechanism などの部品の名詞の直後に引用がある）。著者は比べた相手の引用を文の終わりに置くことも多いので、印が無い文（「In contrast to two-stage detectors, our network predicts all boxes in a single pass [3]」）は「対比」のまま。印があっても、主節以降に否定・instead・without・than などがある、相手が固有の名前・「previous methods」・引用先の題の語を含む、手がかりの前に引用か引用先の名前がある、対比の手がかりが 2 つある、引用先の題が分からない、のどれかなら「対比」のまま。監査済みの Mixture of Experts の 2 本はテストで固定。
- **規則 (b)**（`onlyObservationDiffers`）: 相手が引用先で、主節が「we observe / find」と**測った結果の変化**（「no … growth」「a drop in accuracy」「that the length … stays」）で、それが最後の節の時だけ、比較（弱い線）にする。手法の発見（「we find that a cold-start stage can be skipped」）や問題の設定（「we observe only partial states」）は「対比」のまま。変化の後ろに手法の名詞・we / our・therefore・using・when・without などがある時も「対比」のまま。
- **引用文の表示 (c)**（`s2Relations.ts::quoteText`、`evidenceCueSpan`）: 240 字の上限は同じ。強い線の根拠になる規則（対比・発展）で、先頭から切ると手がかりの語か、その後ろの 40 字（比べた相手）が隠れる時だけ、その周りを残し、切った側に「…」を付ける。ほかの引用文は 1 字も変わらない。弱い線は、引用先の名前が見える方が大事なので、今までどおり先頭から切る。スキーマに引用文の長さの上限は無く（`minLength: 1` だけ）、サイトの上限は 300 字。`provenance.evidence.sha256` は規則に渡した引用文の全文のハッシュなので、表示を変えても同じ。`citation.quote_sha256` は表示した引用文のハッシュで、同じ文字列から作る。公開済みのデータを作り直して照合する所は無いので、今のデータはそのまま有効。
- **#1134 のレビューの残り**: 「split」は data / train / test などの語が付く時だけデータの分割とみなす（channel split は手法）。`onlyEvaluationDataDiffers` は節（`in that …`・`by …ing` を含む）を 1 つずつ見て、全部が「比べられない」の時だけ弱くする。`onlyInabilityStated` は、結果が「… を示す」と続く文を弱くしない。`contrastNamesOtherWork` の要旨の守りは、自分の名前として出る形（「we propose X」「called X」「we show that X」「the resulting model, X」「(X)」、文の主語の「The X is …」「X, a …」「X's …」「On characters, X …」）だけにし、「outperforms X」のような比較の相手は数えない。「X is a popular network」は、要旨が別の名前を紹介している時だけ数えない。名前の前後 400 字だけを読む（長さの 2 乗の時間が掛からないように）。
- **向き**: (a)(b) と、R2-87 の規則（別の名前の手法との対比）で「対比」を外した組は、要旨からも「While X …, our application of …」の文からも「発展」にしない。R2-87 が書いた「『対比』のせいで『引用』になっていた組が『発展』になり得る」道は、これで塞がる。代わりに、R2-87 の形の文があり、要旨だけが「build on …」と言う組は「発展」にならない（引用文の「build on …」は数える）。節・split・結果の分は、#1134 が外した「対比」を戻す向き（弱い → 強い）で、測った範囲では 0。
- **測定（切れた公開の文ではなく、キャッシュの全文で、前の規則と比べた）**: 引用文の規則で付いた公開中の線のうち、入力のハッシュまで一致したのは、学会の家系図 3,698 本の全部と、テーマ 4,891 本中 3,791 本（リポジトリに無い分は Semantic Scholar と arXiv HTML から取り直した）。公開中の「対比」60 本は全部が同じ入力。一致しなかったテーマの 1,100 本（うち強い線は「発展」の 12 本）は、今のキャッシュの文か公開中の短い引用文で比べたか、比べる文が無かった。変わるのは (a) と (b) の 2 本だけ。公開前の練習の版では 0、引用文の記録（6,941 組と 834 組）でもこの 2 組だけ。弱い → 強いは 0。公開中の強い線で表示が変わるのは V* → FOCUS の 1 本だけ（ほかに、今は弱い線の LoRA → Sparse Low-rank Adaptation は、前の規則でも作り直すと「発展」になる組で、その時の引用文が手がかりの周りになる）。
- **変えないもの**: LIMA → SteerLM（6 本まとめた引用の中の 1 本で、対比の相手に入っている）。
- **公開中の線**: `data/` は手で触らない。NeurIPS 2025 を作り直すと、同じ論文の組が選ばれれば、(a)(b) と、#455 の規則で今も弱くなる A-MEM → GAM の 3 本が「引用」になる。ただし、元になる論文の順位の記録（2026-10-13、30 日で期限切れ）は取り直しになるので、組は変わる見込みで、ほかの強い線が増えたり減ったりし得る。V* の表示は ICLR 2025 を作り直すと直る（その時、サーベイ・ベンチマークの守りで Do LLMs Recognize Your Preferences? → How Does Personalized Memory Shape LLM Behavior? も弱い線になる）。

### R2-91（#1123 の残り）たとえの中の extend を「発展」と読まない、#1147 のレビューの残り

- **起きていたこと**: 公開中の NeurIPS 2025 で、The Llama 3 Herd of Models → Teaching Pretrained Language Models to Think Deeper with Retrofitted Recurrence が `extends`。根拠の文は「We view post training fixed depth models with recurrence as a simple addition to the training pipeline, similar to how one would extend the context length during the later stages of pretraining (Grattafiori et al., 2024)」で、extend は一般のやり方とのたとえの中にある。
- **規則 (a)**（`apiRelations.ts::extendsInAnalogy`）: 次の 2 つがそろう extend だけを、手がかりに数えない。(1) 直前が「similar to how one would」「just as one might」「in the same way as you can」のような、一般の人（one / you）を主語にしたたとえ。(2) extend の目的語の全体が量（length・size・depth・window・schedule など）で、そこで終わるか、during / at / after / when が続く。外すのはその extend だけで、同じ文・ほかの文・要旨の「build on …」は今までどおり数える。「similar to how one would extend Llama 3 (X)」「… the depth of Llama 3 (X)」「… the context length method of Llama 3 (X)」は、引用先の話かもしれないので「発展」のまま。
- **規則 (b)**（`classifyV3Rules`）: 「While X …, our application of …」の文と、別の名前への対比なので外した文（「Unlike DenseNets, … [7]」、R2-87）が同じ組にある時、`contrasts` ではなく弱い線にする。引用する側の要旨が X と対比していれば「対比」のまま（要旨の「build on …」は数えない。R2-90 と同じ）。
- **規則 (c)**（`NOT_THE_CITED_WAY`）: 「free from / of」「departs from」「away from」「deviates」「dispenses with」「does away」を足した（「standard deviation」と「dispenses rewards」は数えない）。「our approach departs from the clip-high trick (X)」は部品を取り入れた文ではないので、「対比」のまま残る。
- **規則 (d)**（`citedTarget.ts::ownNameIn`）: 引用先の要旨の「In experiments, ByteNet, LSTM and GRU are outperformed …」のように、名前の一覧の先頭にあるだけの名前を、その論文自身の名前と数えない。「ByteNet, a fast and causal network, …」「We propose ByteNet, LinMT and …」「ByteNet, CharNet and WordNet are introduced」は自分の名前のまま。
- **向き**: (a)(b)(d) は強い線を弱くするだけ。(a) で extend を外した組は、ほかの文か要旨に手がかりがあれば「発展」か「対比」のまま。(c) は、R2-90 の規則が外した「対比」を戻す向き（弱い → 強い）で、測った範囲では 0。
- **測定（全文で、前の規則と比べた）**: 家系図のファイルがある 11 学会の 3,743 本と 21 テーマの 6,390 本。引用文の規則で付いた線のうち入力のハッシュまで一致したのは、学会の 3,583 本の全部と、テーマ 4,891 本中 3,783 本。変わるのは Llama 3 の 1 本だけで、弱い → 強いは 0。公開前の練習の版（3,721 本）では 0、引用文の記録（Semantic Scholar 7,272 組と arXiv HTML 869 組）でも同じ 1 組だけ。画面に出ている引用文 5,949 本だけを使って比べても同じ 1 本。古い形式の ECCV 2024 と ICLR 2026 の強い線 130 本は引用文が無く、比べられない（どの規則も使っていない）。
- **変えないもの**: MAML → Adaptive Gradient-Based Meta-Learning Methods の「発展」。根拠の文「… of the Meta-SGD modification of MAML (Finn et al., 2017; Li et al., 2017), which learns a per-coordinate learning rate; …, our version is more efficient and can be applied to a variety of GBML methods」の modification は Meta-SGD の話で、この文だけでは根拠として弱い。ただし「our version」は MAML を変えた Meta-SGD の自分たちの版で、別の文でも自分の方法を MAML などに使っているので、はっきり誤りとは言えない。
- **公開中の線**: `data/` は手で触らない。マージして Container を配備した後に NeurIPS 2025 を作り直すと、同じ組が選ばれれば「引用」になる。

### R2-92（#1178）要旨の「the original GAN」と、使った論文の名前が付く「対比」

- **起きていたこと**: 公開中の Generative Adversarial Networks で `contrasts` 4 本が誤り。Stacked GAN ← DCGAN・← Improved Techniques for Training GANs（要旨「Unlike the original GAN that …」）、Temporal GAN ← Wasserstein GAN（要旨「Unlike existing … (GAN)-based methods that generate videos …」）、Efficient Geometry-aware 3D GANs ← StyleGAN2（「unlike most existing 3D GANs, we directly leverage a 2D CNN-based feature generator, i.e., StyleGAN2 [29]」）。
- **原因（要旨の 3 本）**: 題ではなく、引用文から読む名前（R2-21 の `contextMethodNames`）。「Generative Adversarial Networks (GANs) [17, 5, 47, 49, 53, 33]」のような 6 本まとめての引用や、「Wasserstein GAN [1]」「Improved GAN [53]」の最後の語から、`gan` がその論文だけの名前になっていた。要旨には引用番号が無いので、名前だけで相手が決まる。
- **原因（StyleGAN2）**: R2-90 の規則は、相手に大文字（3D GANs）があり、「methods」などの語が無く、取り入れた物が「the … trick [N]」の形でなく、後ろに「removing」があるので当たらなかった。
- **一族の名前**（`citedTarget.ts::familyNames`）: 引用文がその論文だけをその名前で引いた所が 1 つも無く（まとめての引用か、長い名前の最後の語だけ）、題もその名前を前からある物として使う（「Wasserstein GAN」「… Training GANs」「Deep Convolutional Generative Adversarial Networks」）時だけ。「Generative Adversarial Networks」「… with Graph Convolutional Networks」は、名前を付けた論文かもしれないので当てない。引用先の要旨がその名前を自分の名前として出している時（「we introduce Motion Diffusion Model (MDM)」）も当てない。
- **規則 (a)**（`apiRelations.ts::contrastWithFamilyOnly`、要旨だけ）: 引用先を一族の名前でしか呼んでいない対比のうち、相手が「the original / vanilla GAN」か、「GAN-based methods that generate videos」のように種類を絞った一族で、その対象（videos）が引用先の題にも要旨にも無いものを数えない。種類は、手法が何を出力するか（generate・synthesize・edit・render などの動詞）だけで見分ける。「that require …」「that use a single generator」「which suffer mode collapse」のような必要・手段・欠点は一族全体の話なので「対比」のまま。「Unlike existing GAN-based methods, …」のような一族全体は引用先を含むので「対比」のまま。引用先の要旨が無いか途中で切れている時も、そのまま。
- **規則 (b)**（`contrastedUserTakesCited`）: 「unlike A, we use / leverage / adopt … a B, i.e.（namely）, X [N]」で X が引用先、A が引用先を引用も名指しもしていない時は、比べただけの弱い線にする。「do not use」「smaller than」や、後ろに「but」「replace」などがあれば「対比」のまま。
- **向き**: どちらも `contrasts` を弱くするだけ。(b) で外した組には、要旨から「発展」を付けない（R2-90 と同じ）。
- **測定（前の規則と比べた）**: 家系図のファイルがある 11 学会の 3,742 本と 22 テーマの 7,555 本。変わるのは上の 4 本だけで、弱い → 強いは 0。公開前の練習の版（3,721 本）と、引用文の記録（Semantic Scholar 7,272 組・arXiv HTML 869 組）では 0。同じテーマの正しい対比 3 本（Generating Videos with Scene Dynamics、Unsupervised Discovery of Interpretable Directions、GAN Dissection）は残る。

### 最初の本番の公開（#1082・#1084、2026-12-29）

- **経路**: 段階 4（#1084、D-57-41 ★a）は 2026-12-29 01:19 JST に開いた。運用者が `prod-publish` の確かめだけ（`dry_run`、V の判定 pass）→ `apply: true` 1 回 → Cloudflare の Publisher（GitHub App）が develop に commit `63dd8005`（01:43、4 ファイル）→ `pages.yml` が配る（`gate.test.ts` の時計で 1 回失敗、#1094 → #1095 の後に 02:12 に成功、run 52343445151）。
- **Federated Learning**: 25 論文・127 関係。`themes/_quality.json` は focus 5・off_topic 0・template 0・year_reversals 0。品質表は availability `ready`・tier `unaudited`（監査は未着手）。公開 manifest は 17 テーマ・計 842 論文になった。元の 16 テーマの家系図は変更なし（commit `63dd8005` が変えたのは FL の `lineage.json`・`themes-manifest.json`・`_quality.json`・`lineage-quality-v1.json` の 4 ファイルだけ。サイトの `themes/` の 67 ファイルが develop と一致したことは #1082 のコメント）。
- **残り**: #1094（公開の前に全部のテストを流す仕組みと、同じ形のテスト）・#1091（取り下げるときに残る穴）。練習 B（`pages-rollback.yml` を本番で動かす）は行わないと決めた（D-57-46）。フォームからの依頼（theme-on-demand）は今までどおり GitHub Actions。

### R2-6 の続き（#711）作り直しの再試行を Worker の cron から起動する

- **問題**: `regen-retry.yml` は GitHub の `schedule:`（`17 9 * * *`）で動いていたが、GitHub 側の慢性的な遅れで開始が 6〜17 時間ずれ（12/10 の枠は +17.35 時間、run 48699637229）、12/2 の枠は実行されなかった。
- **変更**: `regen-retry.yml` から `schedule:` を外し、`workflow_dispatch` だけにした。本番 Worker の唯一の Cron Trigger（`30 0 * * *`、毎日 09:30 JST）の `scheduled()` が、曜日の条件なしで毎日 `regen-retry.yml` を dispatch する（`REGEN_RETRY_WORKFLOW_FILE`、入力なし、`DISPATCH_MODE=live` のときだけ）。dispatch に失敗したら問題 `dispatch:regen-retry` として見張りの通知に載る（`conference-watch` と同じ形）。Cron Trigger は増やさない（アカウントで 5 個まで・他プロジェクトと共有。`wrangler.jsonc` は変えていない）。
- **前後**: 前 = GitHub の schedule、開始のずれ 6〜17 時間・欠落あり。後 = Worker の cron（`conference-watch`・`theme-feeds` で実績のある経路）。GitHub の `schedule` を持つ workflow は 3 本 → 2 本（`lighthouse`・`prod-e2e`）。
- **時刻の変更の影響**: 09:17 UTC は Gemini 無料枠の日次リセット（太平洋時間 0 時 = 07:00/08:00 UTC）の後を狙った時刻だった。新しい 00:30 UTC はリセットの前になる。LLM なしの既定（R2-24、`PAPERPILOT_LINEAGE_LLM=off`）では上限切れは記録されず `regen-pending.json` は空なので、毎日の run は何もせず終わる。LLM を有効にした run だけがテーマを残し、そのときはリセット前の再試行で再び上限に当たり得るが、試行ごとに回数が増え、5 回で再試行の対象から外れて見張り（`regen-pending:<theme>`）が人に渡す。
- **テスト**: `apps/api/test/watchdog/scheduled.test.ts`（月〜日の 7 日すべてで 1 回ずつ dispatch・入力なし・ref は develop、失敗時の `dispatch:regen-retry` と PAT の伏せ字、PAT なし、dry-run では dispatch しない）、`workflow-dispatch-contract.test.ts`（月曜の dispatch 一覧に `regen-retry.yml`）、`r2-6-regen-reliability.test.ts`（`on:` は `workflow_dispatch` だけ・Worker が毎日 dispatch する、を固定。旧 schedule のピンを置き換え）。
- **反映**: マージ = Worker のデプロイ（Workers Builds）。マージ後 7 日間、00:30 UTC ±5 分に `regen-retry` の run が付くかを確かめる（付かなければ見張りが `dispatch:regen-retry` で知らせる）。
- **軽微フォローアップ（2026-12-12・#714 レビュー・動作不変）**: ① `scheduled.ts` のコメントの Gemini リセット時刻を workflow ヘッダと同期（midnight Pacific = 07:00/08:00 UTC・DST 依存。コメント行のみ・ランタイムコードの diff 0）。② `r2-6-regen-reliability.test.ts` のソースピンを空白正規化（`replace(/\s+/g, " ")`）＋括弧内の空白と末尾カンマの許容で書式非依存にした（ピン内容は不変: トークン・順序・live ゲート・毎日 dispatch。無害な引数の折り返しで旧ピン RED → 新ピン GREEN、live ゲート削除・毎日 dispatch 削除の mutation でそれぞれ RED を確認）。残る軽微 3 件（GitHub API 一時失敗の alert 往復通知・concurrency の pending 1 枠・subrequest +1）は #711 に既知挙動として記録（挙動変更・alert 抑制はユーザー判断）。

### R2-6 の続き（#720）Groq の pacing を workflow から渡せるようにする

- **問題**: `providerFactory.ts` の `groqConfigFrom()` は `PAPERPILOT_GROQ_RPM` を読むが、生成の workflow（`regen-themes.yml`・`theme-on-demand.yml`）は渡していなかった。gpt-oss 系の pacing は 20 RPM（`groq.ts` の `MODEL_PACING`）なので、無料枠が 10 RPM に下がるときに workflow から合わせる手段がなかった（12/14 から 10 RPM・100 RPD という第三者報告あり。公式の一覧は 12/13 17:32 JST 時点で 30 RPM のまま）。既定は LLM なし（R2-24）で、12/9 の theme-on-demand 2 本と公開中のテーマ 16 本は Groq 呼び出し 0 回（#443 の 12/13 の集計コメント）なので、今の影響は 0。
- **変更**: theme CLI を起動する 3 step（`regen-themes` の「Regenerate requested themes」、`theme-on-demand` の「Generate theme lineage」「Generate expanded theme lineage (upgrade run)」）の `env:` に `PAPERPILOT_GROQ_RPM: ${{ vars.PAPERPILOT_GROQ_RPM }}` を足した。dispatch 入力ではなくリポジトリ変数にした（Worker が dispatch する theme-on-demand でも共通に効き、step の入力検査を増やさない）。
- **既定は不変**: YAML に数値の既定を書かない。変数が未設定なら GitHub は空文字を渡し、`positiveNumber("")` は `undefined` → モデル既定（gpt-oss-120b / 20b は 20 RPM・6000 TPM、ほかのモデルは 25 RPM）がそのまま効く。値は `env:` 経由だけ。数値でない値は無視されて既定に戻る（既存の動作）。
- **契約テスト**（11 件 = workflow 6・provider 5。API 呼び出し 0）: `apps/pipeline/test/workflows/i720-groq-rpm-pacing.test.ts`（3 step が同じ式〔数値の既定なし〕で渡す、theme CLI を起動する step の集合と変数を持つ step の集合が一致、LLM スイッチ〔`PAPERPILOT_LINEAGE_LLM`〕を持つ step はすべて変数も持つ、`run:` に展開しない）、`apps/pipeline/test/lineage/llm/groqRpmContract720.test.ts`（`buildProvider` → 本物の `requestWithRetry` → モックの無料枠。未設定（空文字）で 3000 ms 間隔のまま、`10` なら 10 RPM のモックに 25 回呼んで 429 が 0・窓内最大 10 回〔既定のままでは同じモックで 429 になる〕、日次上限〔RPD〕の 429 で遮断器が閉じたあとは要求も pacing 待ちも増えず `deriveRelation` がヒューリスティックの辺〔`year_cite`・論文固有の rationale〕を返す、Groq → Gemini の代替連鎖では閉じた Groq の分を Gemini が引き受け Gemini の日次上限のあとはヒューリスティック）。修正なしで契約テストは初回から緑（既存の動作の固定）。workflow 側は変更前に 4 件 RED。
- **GLM レビュー 1 回（PASS・重大 0）の軽微指摘への対応**: 報告の時制を明記（12/14 から下がる報告。公式は 12/13 時点で 30 RPM）、既定のままの試験でモデル（`openai/gpt-oss-120b`）を明示、LLM スイッチを持つ step が変数も持つ第二の網を追加、冗長な assert を削除。
- **残る作業**: 変数に値を入れるかどうかはユーザー判断（`gh variable set PAPERPILOT_GROQ_RPM --body 10`。Groq の公式の一覧が変わってから）。pacing の間隔は前の呼び出しからちょうど 60/RPM 秒（実際は応答時間ぶん長い）なので、実 Groq の窓の境界が気になるなら 9 など余裕のある値でもよい。CLAUDE.md の「内蔵の RPM 制限（既定 25）」の一文は保護ファイルのため未更新（gpt-oss 系は 20）。#722（拡張 run の step が LLM の鍵を渡さず `PAPERPILOT_LINEAGE_LLM=on` で exit 3 になる）は別 Issue。

### R2-6 の続き（#750）Groq の内蔵 RPM を Free Plan の 10 RPM に下げる

- **問題**: #748 の検証で、Groq の Free Plan は 2026-12-19 時点で `openai/gpt-oss-120b`・`openai/gpt-oss-20b` とも 10 RPM / 100 RPD / 8K TPM / 200K TPD（https://console.groq.com/docs/rate-limits 。この PR でも同じ表を再確認）。`groq.ts` の `MODEL_PACING` は 2 モデルとも 20 RPM のままで、コメントも 30 RPM のままだった（#720 は変数で合わせる道を用意しただけ。公式の一覧が 12/13 時点で 30 RPM だったため既定は下げなかった）。既定は LLM なし（R2-24）なので本番への影響は 0。LLM を on にした run は上限の 2 倍の速さで聞くので 429 が増える。
- **変更**: `MODEL_PACING` の 2 行を `{ rpm: 10, tpm: 6000 }` に。TPM は Free Plan の 8K から変わらないので 6000（余裕 25%）のまま。分類の質問は推論込みで最大 約 1.5K トークンなので、実際には TPM の方が先に効き（60 秒で約 4 回）、RPM は短い質問の上限になる。呼び出しの間隔は前の呼び出しの開始から 60/RPM 秒ちょうど（応答が遅ければそれ以上）なので、直列の run は 60 秒あたり最大 10 回。窓の境界が気になるなら `PAPERPILOT_GROQ_RPM=9`。コメントに確認日と URL。`PAPERPILOT_GROQ_RPM`（workflow のリポジトリ変数を含む）での上書きはそのまま。`MODEL_PACING` にないモデルの既定 25 RPM は変えていない。日次 100 回（RPD）は追わない（別 Issue）。
- **コメントだけの修正**（動きは変わらない）: `providerFactory.ts`（`LLM_RATE_DELAY.groq = 2.2` は会議の系譜の builder が分類の後に入れる追加の待ち時間で、Python 移植の値のまま。gpt-oss では provider 側の 6 秒が先に効くので実効は 8.2 秒/回〔前は 5.2 秒〕に変わる。20b の行の上限）、workflow 3 step の `PAPERPILOT_GROQ_RPM` の注釈、`data/config/.env.example`、`data/config/config.yaml` の Stage 4 の provider 一覧、この文書の D2。
- **テスト**: `groq.test.ts`（120b は 6 秒、20b も 6 秒、`MODEL_PACING` にないモデルは 25 RPM の 2.4 秒のまま、使用要約の `pacing_wait`）、`providerFactory.test.ts`（既定 6000 ms、上書きは既定と違う値 30 → 2000 ms で固定、不正な値は既定に戻る）、`groqRpmContract720.test.ts`（未設定で 6000 ms、未設定のまま 10 RPM のモックに 25 回呼んで 429 が 0・窓内最大 10 回〔#750 の本体〕、20 RPM の上書きは同じモックで 429 になる〔モックが 2 つを区別できることの証明。既定が 20 RPM だったときの役割を上書きに引き継いだ〕、日次上限の遮断器と Groq → Gemini の代替連鎖は不変）。`MODEL_PACING` を旧に戻すと 7 件が RED、修正後は対象 14 ファイル 263 件が GREEN。
- **保護ファイル**: CLAUDE.md の「内蔵の RPM 制限（`openai/gpt-oss-120b` と `openai/gpt-oss-20b` の 2 つだけ 20、他のモデルは 25 …）」は 10 が正しい。PR 本文に変更箇所を書いた（#720 のときの「既定 25」の文は #748 で更新済み）。

### #618・#914 OpenAlex の一括取得が外した ID（記録・関門・見える化）

- **#618（PR #912、2026-12-24 merge）**: `filter=openalex:W1|W2…` が 200 のまま外す work（統合された ID・expansion work）を `fetchRelated` が関係キャッシュの `left_out` に残し、`BuildCompleteness.leftOutIds` に渡す。`leftOutGateBlocks` は抜けた ID の公開ノード `openalex:<ID>`（かそれに付く公開辺）が作り直しで消えると exit 4。DOI/arXiv が同じ別 ID のノード（題名が強く食い違わない）と R2-76 の意図した除外は数えない。取り寄せ直して戻すかは #913（オーナー判断）。
- **#914（この続き、公開データは不変）**: regen-themes の要約に exit 4 のテーマと結果 JSON の理由を出し、#618 の拒否（理由が `LEFT_OUT_REFUSAL_PREFIX` で始まる）は `::error::` と `verdict` の失敗にする。`allow_incomplete` 入力（テーマの一覧、既定は空）で書いたテーマだけに `--allow-incomplete` を渡す（手順は runbook「OpenAlex が外した論文で作り直しが止まったとき」）。拒否の理由に、人が確かめる公開ノードの ID と題名（最大 3 本、表示だけ）を足した。キャッシュに当たったときは関係キャッシュを 1 回だけ読む（`readVersionedCacheWithKeys`）。
- **一致の判定（#914 の (3)）**: 既知の 2 件は、作り直しが持つ情報だけでは同じ論文と言える根拠が無いので、一致扱いにしない（人が確かめる exit 4）。graph-neural-network の W4210257598（UTS の機関リポジトリ版）は公開ノードに DOI も arXiv も無い。統合先 W2907492528 は DOI 10.1109/tnnls.2020.2978386・arXiv 1901.00596 を持つが、公開側に照らす識別子が無い。low-rank-adaptation の W4307934937（AdaMix）は公開ノードの arXiv 2210.17451 が、統合先 W4281643738 の arXiv 2205.12410 と違う。2210.17451 は統合先の `locations` の 2 つ目にしか無く、ノードは最初の arXiv しか持たない（`arxivIdFromWork`）。題名は鍵にしない（絶対ルール 17）。`locations` の全 arXiv を拾うにはノードかキャッシュの形を変えることになり（出力のバイトが変わる、キャッシュに当たった run と取り直した run で判定が変わる）、1 本ずつの GET を足すと外部呼び出しと offline 再生の記録が変わるので、入れていない。2 件は `openalexLeftOut914.test.ts` で「拒否され、題名つきで知らせる」ことを固定した。
- **#916（#915 のレビューの続き、公開データは不変）**: `--allow-incomplete` は展開の関門（`expansionGateBlocks`）と #618 の関門（`leftOutGateBlocks`）の両方を外すので、人が #618 の拒否を確かめて回した再実行で一時的な展開の失敗が重なると、公開ノード・辺を失ったテーマが公開されえた。CLI に `--allow-left-out`（#618 の関門だけを外す）を足し、2 つの関門の順と外し方を `themeIncompleteGateBlocks` にまとめた（`allowIncomplete` は両方、`allowLeftOut` は #618 だけ）。regen-themes の入力は `allow_left_out`（`allow_incomplete` は同じ意味の非推奨の別名）で、渡すのは `--allow-left-out` だけ。要約の「Rebuilt with」は rc=0 のテーマだけ、`refused:` の理由も 1 行にし、理由は jq でコードポイント単位に 400 文字で切る（`${msg:0:400}` はロケールが C だとバイトで切り、UTF-8 の途中で切れる）。#618 の拒否の文は「pass --allow-left-out」を案内する。 レビュー（FAIL）を受けて: snapshot の manifest の正規化済み引数には `allowLeftOut` を付けたときだけ入れる（常に `false` を入れると、#916 より前の snapshot がすべて「argv differs」で再生を拒まれる。#849 の `now` と同じ規則。#894/#912/#915 は CLI の引数を足していないので同じ漏れは無い）。`allow_left_out` のテーマが別の関門で止まったら `::error::` と要約の行で示し、両方の入力の重複を除き、非推奨の警告は別名が実際にテーマを書いたときだけ出す。
- **`--allow-left-out`（#916 の前は `--allow-incomplete`）で公開した版は抜けた ID の記録を残さない**: 公開物（`lineage.json`・`meta.completeness`）にも結果 JSON にも、どの ID が外され、どの公開ノードが消えたかは書かない。残るのは関係キャッシュの `left_out`（公開されない作業用の状態で、Actions のキャッシュの期限で消えうる）と、その run のログ・要約（`::warning::allow_left_out: …` と `Rebuilt with --allow-left-out`）だけ。通したら Issue に記録する（runbook）。
- **テスト**: `openalexLeftOut914.test.ts`（11 件: R2-76 の除外、arXiv だけの統合〔版の接尾辞・URL 形〕、DOI が同じでも題名が違えば数える、既知の 2 件、一時的な失敗でも `left_out` は台帳に届きキャッシュは書かない、1 回読み、キャッシュから `left_out` を戻す、`S2Expansion` の S2 で取り戻したときの転送、`stats` 付きの cross-node の転送、CLI の `--allow-incomplete`）。転送の 3 行をそれぞれ消すと対応するテストが落ちる。`test/workflows/i914-regen-left-out.test.ts`（入力・slug の読み替え・不正な値で止まる、偽の CLI で step を通しで動かし要約・`::error::`・`left_out` の出力・テーマ別の `--allow-incomplete`、`verdict`）。
