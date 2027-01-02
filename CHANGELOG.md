# Changelog

All notable changes to PaperPilot are documented here. This project
follows [Semantic Versioning](https://semver.org/) and the
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format.

## [Unreleased]

### Fixed — アカウントの表を直し、練習用の本物の D1 で確かめた（未配備。Refs #1205・#1188）

- 行の番号を指した `INSERT OR REPLACE` で、他人の家系図と依頼、停止の記録、最後の管理者を消せた。`lineages`・`requests`・`blocks`・`users` を `WITHOUT ROWID` にして無くした。番号（主キー）を指した形は、次の移行（0003）の trigger で閉じる。
- 練習用の D1 に移行を当て、全部のテストと、表の決まりを 1 つずつ破る新しいテストを通した。時点の復元と、その後の当て直しも 1 回練習した。終わった後は空にしてある。本番用のデータベースはまだ無く、今のサイトの動きは変わらない。
- 分かったこと: `PRAGMA` は要求が終わっても残り、全員の `CHECK` を切れる（コードと移行で禁止した）。時刻を渡す復元は 2 分以上ずれることがあるので、印（bookmark）で戻す。
- 練習用の D1 だけを使う命令 `practice:d1`・`practice:clean` と、手順書を足した。CI では動かない。

### Changed — 受付をわざと止めている間は、見張りが異常と知らせず、サイトがそう書く（Refs #1204・#1188）

- KV の印 `planned_pause`（版・理由・日時だけの決まった形）がある間、毎日の見張りは「受付が止まっている」を異常ではなく状態として扱い、Issue を開かない。ほかの問題は今までどおり知らせる。
- 印が無い・読めない・形が違う・日時が先の時は、今までどおり知らせる。受付を開けた後に印が残っていれば、1 回だけ書く。
- `/api/health` の中身は変わらない。理由は Workers Logs にだけ出る。
- テーマのページは、受付が止まっている間「＋ 新しいテーマを依頼」を出さない。ボタンは「新しいテーマの受付について」になり、開くと、受付を止めていることとアカウント機能の準備中であることを書く。「依頼したテーマは…公開されます」の文、無いテーマを開いた時の「このテーマを依頼」、送信が断られた時の GitHub Issue へのリンクも出さない。
- Worker に届かない時は、理由を言わず「確かめられませんでした」とだけ出す。ボタンの大きさは、どの状態でも同じ。
- トップページのリンクを「テーマの一覧・依頼」から「テーマの一覧」にした。

### Added — アカウントと「自分の家系図」の画面（見本のデータ。公開中のサイトには入らない）（Refs #1196・#1188）

- 設計 58 §3 の画面を作った: ログイン、はじめての確認、自分の家系図（依頼・残りの件数・上限の案内・一覧）、待つ画面、1 件の表示（今の家系図の画面を再利用）と削除、アカウント、ログアウト、退会、ログアウト中とエラーの状態。
- 中身は見本のデータだけで、サーバーは呼ばない。本物の API は別の PR でつなぐ。
- ふだんのビルドには入らない。`PAPERPILOT_ACCOUNT_SCREENS=1` を付けてビルドした時だけ出る。今のページの見た目と動きは変えていない。
- 非公開の画面からは、公開の Issue を開くリンクと、テーマ名を含む外部へのリンクを出さない。
- レビューの指摘を直した: 操作の失敗と期限切れの案内、5 秒ごとの読み直しに失敗しても画面を残す、ログアウトの後に入力が残らない、上限の文は 1 回だけ、待つ画面の目安の時間、言葉づかい（設計 58 も同じ文に直した）。
- フラグなしのビルドにこの画面が出たら、postbuild で失敗する。

### Fixed — `pnpm-lock.yaml` に apps/accounts の行が無く、GitHub の公開の処理が止まりうる形（Refs #1195・#1198）

- 行が無いと `pnpm install --frozen-lockfile` が lock を書き換え、昇格の処理が「許していない変更」として断る。行を足し、全部のパッケージに行があることをテストで見る。`apps/*/package.json` の変更でも image の検査を流す。

### Added — Container を起こす前に、費用の許しを取る（スイッチは切。Refs #1194・#1188・#1184）

- 生成・検査・練習・運用者の起動が、どれも起こす前に同じ台帳へ「最悪の額」を取り置き、止まったと確かめてから実際の時間と CPU（測った値の 1.25 倍。測れなければ全部使ったとみなす）に直す。
- スイッチは pipeline の Worker の `COST_PERMIT`（`off`・`record`・`enforce`）。無い間は `off` で、読み書きもせず、動きは今までどおり。`record` は数えるだけで、断らず、待たせない。
- 今月の数は、運用者だけが `GET /api/theme-route/cost` で見る。テーマ名と依頼の番号は出ない。
- 使い始めるには Container の配備が要る。関門のコードの組は変わらない。

### Added — アカウントと、本人だけの家系図のデータベースの土台（未配備。Refs #1195・#1188）

- `apps/accounts` に、D1 の表（移行 2 本）と、読み書きの関数を足した。依頼・完成・失敗・取り消し・家系図の削除・退会・停止・管理者の役の変更と、定期の掃除。
- **本番の動きは変わらない。** データベースは作っておらず、公開の URL・口・定期実行・配備も無い。本番の Worker の束に入っていないことをテストで確かめる。今のサイトへの依頼は、これまでどおり全員に公開される。
- 家系図の本人の読み書きは、どの文にも持ち主の条件がある。他人の番号と、存在しない番号の答えは同じ。
- テストは、メモリ上の SQLite と、手元で動く D1（workerd）の両方で走る。Cloudflare 上の D1 では、まだ試していない。

### Fixed — 依頼から完成まで、家系図の番号を同じにした（未配備。Refs #1200・#1188）

- 家系図の番号を依頼の時に決め、待つ画面も、できた後の画面も同じ URL で開けるようにした。前は、できた瞬間に番号が変わり「見つかりません」になる作りだった。拡張・作り直しの後も変わらない。
- 件数の記録の番号は別のまま。家系図やアカウントを消した後に、件数から家系図をたどれないことを全部の表で確かめる。
- 作れなかった・取り消した依頼を、24 時間を待たずに本人が消せる。件数は変わらない。
- 作り直しの途中で家系図を消すと、作り直しも取り消す。前は、消した後に戻ってきた。
- `REPLACE` などで、ログインの方法が別のアカウントに移るのを、表の側でも断る。
- 家系図を別のアカウントへ移すこと、依頼の番号から作った生成の番号、開いている依頼の横に同じテーマの家系図を足すことも、表の側で断る。
- 退会の時に残す停止の記録は、時刻を日に丸める。月をまたいで続く作成の件数は、終わるまで消さない。
- データベースはまだ無いので、最初の移行の SQL を直接直した。本番の動きは変わらない。

### Docs — 作った本人だけが見られる家系図とアカウントの設計（Refs #1188）

- 今後作る家系図を、作った本人のアカウントにだけ残す形を設計した（設計 58）。公開中の 22 テーマは見本のまま。
- アカウントの作成・ログイン・削除の画面と文言、一般の利用者と管理者の 2 つの役、管理画面と操作の記録も設計した。
- データベースは Cloudflare D1（決定済み）。表・変更の当て方・復元と退会の関係・書き出しを書いた。
- 1 人の件数・全体の件数・1 か月の費用の 3 つの上限（サーバーで確かめ、分からない時は断る）を書いた。
- レビューの指摘（M1〜M9）を反映した。非公開専用の台帳、公開の Issue への導線を出さないこと、停止と件数を退会の後も残す表、消えるまでの正しい期間、件数と費用の組、招待の前に要るもの、ログインの決まりを足した。
- 見えるまでの時間の見込みを、ふつうの回 255 秒・検査を軽くした後 約 239 秒（どちらも計算）に直した。
- アカウントができるまで新しい依頼の受付を止めることを勧める。文書だけで、コード・スイッチ・本番は変えていない。

### Changed — 新しいテーマを Cloudflare で作る上限を、1 か月 10 件にした（Refs #1184）

- 1 か月 100 件から 10 件（UTC）に下げた。1 日 10 件と、超えた分を断らずに GitHub で作ることは変わらない。

### Fixed — 後から足す古典の論文で、再掲された同じ論文が 2 つ入る（Refs #1081）

- 後から足す古典の論文も著者全員を記録して比べる。前はノードに残る 5 人だけで比べ、著者が 6 人以上だと同じ論文と分からなかった。
- 早い版と遅い版が両方とも候補のときは、早い版を先に見る。まとめる規則そのものは変えていない。
- 引用数を遅い版から採ったときは、その出所（`citation_count_source`）も合わせる。
- 関門のコードの組が変わるので、マージの後に Container の配備が要る。

### Changed — 新しいテーマを作る Container のメモリを減らし、確かめる側を後から起こす（Refs #1187・#1184）

- 作る側・確かめる側のメモリを 8 GiB・12 GiB から 4 GiB ずつにした。CPU とディスク、検査の中身は変えていない。`ROUTED_SIZES` の 1 行で戻せる。
- 確かめる側は、作る側の 90 秒後（先に終わればそのとき）に起こす。記録のある 19 組では、見えるまでの時間は変わらない計算。
- メモリ不足で落ちた run は、理由を付けて GitHub に渡す。何も公開しない。
- run ごとにメモリの最大と CPU 時間を記録する。見えるのは運用者だけ。
- 関門のコードの組が変わるので、マージの後に Container の配備が要る。

### Fixed — 確かめの記録の書き損ねだけで、Cloudflare の経路を止めない（Refs #1162・#1151・#1152）

- V の記録（run の目録・`gate.json`）が無いだけのときは遮断器を開かず、その依頼だけを GitHub に渡す。運用者への知らせは 1 件出る。記録どうしの食い違いでは今までどおりすぐ開く。
- 待たせた依頼と練習の確かめも、記録が遅れて着く場合は 60 秒おきに 4 回まで見直す。
- 総説 2 本が同じ一覧を持つとき、読み取り中の OpenAlex の要求をもう一度送らない。
- 関門のコードの組が変わるので、マージの後に Container の配備が要る。

### Fixed — 何年も後に再掲された同じ論文が、家系図に 2 つ載る（Refs #1081）

- Generative Adversarial Networks に、2014 年の NeurIPS / arXiv 版と 2020 年の CACM の再掲が別々に載っていた。題名が完全に同じで、著者全員（2 人以上）が姓名で一致し、arXiv id が片方だけ、出版社の DOI が多くて 1 つのときだけ、年が離れていても 1 つにまとめる（`reprint-all-authors-v1`）。短い題名（3 語・20 文字未満）は対象外。
- 早い版を残す（2014 年）。引用数は大きい方。遅い版への引用は、参考文献リストを読み直して早い版への辺として作る。遅い版が引用した論文との辺は残さない。
- 公開中の 22 テーマでまとまるのはこの 1 組だけ。直るのはこのテーマの作り直しの後。
- 関門のコードの組が変わるので、マージの後に Container の配備が要る。

### Fixed — 要旨の「Unlike the original GAN …」から、別の論文への「対比」を作らない（Refs #1178・#1123）

- まとめての引用や長い名前の最後の語から読んだ名前（GAN）を、その論文だけの名前として扱わない。要旨の対比の相手が「the original GAN」か、引用先と関係の無い種類（「GAN-based methods that generate videos」）なら、対比の線を付けない。一族全体への対比は今までどおり。
- 「unlike A, we leverage … a generator, i.e., X [N]」の X は使った論文なので、対比にしない。
- 公開中の線を比べ直し、変わるのは Generative Adversarial Networks の誤った対比 4 本だけ（弱い → 強いは 0）。直るのはこのテーマの作り直しの後。
- 関門のコードの組が変わるので、マージの後に Container の配備が要る（設計 41 R2-92）。

### Fixed — ACL Anthology の収集: ID の形の確認と、撤回・編集注記の警告（Refs #1149）

- 型の無い `<url>` が Anthology の ID の形（`2026.emnlp-main.1` か `P19-1001`）でないときは使わず、コレクション・巻・番号から導いた ID を使う。
- `<editorial-note>`・`<retracted>`・`<removed>` のある論文は、ID と一緒に WARNING を出す。行は今までどおり出力する。

### Fixed — 先出しを見せ始める前の直し（#1171、Refs #1158・#1167・#570）

- develop の品質の表だけで隠した・格下げしたテーマも、サイトに出る前の表示（先出し）を終わらせる。前は一覧・`lineage.json`・止める一覧だけを見ていた。
- 送り終わっていない答えもメモリの上限に数え、上限を 16 MiB にした。10 秒の打ち切りの時計を最初の読みの前から始める。読む口の HEAD は 404。
- 手順書に、取り下げと一時的な非表示の最初の 1 手（`fresh_drop`）と、スイッチ `theme_fresh` の入れ方・見ること・戻し方を足した（p5-runbook の自動 11）。スイッチは切のまま。

### Added — 公開したばかりのテーマを、サイトに出る前に画面で見せる（画面の側、#1163、Refs #1158・#570）

- サイトの一覧に無いテーマを開いたときだけ、Worker に 1 回聞き、公開済みの 4 ファイルがあれば読んで見せる。静的なデータと同じ関門（品質表・sha256・大きさ・形）を通ったものだけを、いつもの「未監査（自動生成）」の印と、1 行の案内つきで出す。サイトに載った後はサイトの方だけを使う。
- 依頼の待つ画面は、Worker から読めると分かったら、中身を確かめてから系譜へ移る。
- Worker のスイッチが切（今の状態）の間は、表示も待ち時間も今と同じ。増える要求は「存在しません」の画面での 1 回だけ（返事が取れなかったときだけ、もう 1 回）で、その表示は返事を待たない。

### Docs — 新しいテーマを約 30 秒で見せる設計（#1158、Refs #570・#1011）

- サイト全体の作り直しを待たずに、公開の commit が済んだ新しいテーマを、今の Worker が R2 から先に見せる形を設計した（設計 57 §19.10）。4 つの形を、秒数・費用・失敗・安全・戻し方で比べた。
- いつもの `pages.yml` の公開は後から必ず続き、正しい元のまま。先出しが落ちても今の時間に戻るだけ。
- 文書だけで、コード・スイッチ・本番は変えていない。見せ始める前にオーナーの承認が 1 つ要る（D-57-72）。

### Added — 新しいテーマを、サイトに出る前に R2 から読む口（Worker 側。スイッチは切のまま）（#1167、Refs #1158・#570）

- develop に commit したテーマの 4 ファイルを、Worker が commit と同じバイトだと確かめて記録し、`GET /api/themes/fresh` と `/api/themes/fresh/file` で返せるようにした（設計 57 §19.10）。
- KV の鍵 `theme_fresh` が `on` のときだけ返す。無い・読めない・形が違うときは切で、今の公開の動きは変わらない。画面はまだ使わない。
- 運用者は 1 件ずつ、すぐに下げられる（`fresh_drop`）。develop から消えたテーマは見回りが下げ、記録は 30 分（延ばしても 24 時間）で切れる。

### Docs — 新しいテーマを約 30 秒で見せる設計（#1158、Refs #570・#1011）

- サイト全体の作り直しを待たずに、公開の commit が済んだ新しいテーマを、今の Worker が R2 から先に見せる形を設計した（設計 57 §19.10）。4 つの形を、秒数・費用・失敗・安全・戻し方で比べた。
- いつもの `pages.yml` の公開は後から必ず続き、正しい元のまま。先出しが落ちても今の時間に戻るだけ。
- 文書だけで、コード・スイッチ・本番は変えていない。見せ始める前にオーナーの承認が 1 つ要る（D-57-72）。

### Fixed — 「similar to how one would extend …」のたとえを「発展」と読まない（Refs #1123）

- 一般のやり方とのたとえの中で、量（context length など）を extend すると言うだけの文を、「発展」の根拠にしない。引用先そのものを extend する文と、ほかの「build on …」は今までどおり。
- #1147 のレビューの残り: 「While X …, our application of …」と別の名前への対比が同じ組にある時は弱い線にする。「departs from」「free from」などの後の部品を、取り入れた部品と読まない。引用先の要旨で名前の一覧の先頭にあるだけの名前を、その論文自身の名前と数えない。
- 公開中の線を全文で比べ直し、変わるのは NeurIPS 2025 の The Llama 3 Herd of Models → Teaching Pretrained Language Models to Think Deeper with Retrofitted Recurrence の 1 本だけ（弱い → 強いは 0）。直るのは NeurIPS 2025 の作り直しの後。
- 関門のコードの組が変わるので、マージの後に Container の配備が要る（設計 41 R2-91）。

### Changed — 文書・テストだけの merge が挟まっても、Cloudflare で作ったテーマを先に公開する（Refs #1166・#1148・#570）

- 最後の公開の後に `docs/`・一番上の `*.md`・`apps/api/test/`・`apps/pipeline/test/` だけを変えた commit や merge があっても、速い道を使う。develop の本線を 1 段ずつ見て、merge は本線との差の全体で判定する。ほかのファイル・symlink・実行可能ファイルが 1 つでもあれば、今までどおり全部の検査の道。2 週間の記録でのリプレイでは、速い道になる時間が 27% → 42%。
- テーマを配備した後に失敗し、続く全部の検査の道も終わらなかったときも、`post-publish` の Issue で知らせる。人が直した版が全部の検査を通って公開されたら、その Issue を閉じる。
- `data/config/theme_adjacent_nodes.json`（サイトの中身を変える）だけの変更でも公開が始まるようにした。Worker の見張りの一覧も同じにした。

### Changed — Cloudflare で作ったテーマも、全テストを待たずに先に公開する（Refs #1148・#570）

- 最後に記録された公開から後が Publisher の App の commit だけで、変わったのがテーマのデータだけのとき、`pages.yml` は読者を守る検査（web build・data-only の検査・監査・build 出力を読むテスト）の後に公開し、全テストは公開の後に流す。commit からサイトまで約 500 秒 → 約 95 秒の見込み（本番での 1 回目は未確認）。
- どの commit についても、作者・GitHub の署名・親・変えたファイルを機械で確かめる。人の commit や merge が 1 つでも挟まる、API が読めない、検査が赤、ロールバックの後、のどれでも、同じ run で今までの全部の検査の道に戻る。
- 公開の後の全テストが通らなければ、GitHub で作ったテーマと同じ Issue（`post-publish`）で知らせる。自動では戻さない。
- 公開の基準・関門のコード・Worker は変えていない（Container の配備は要らない）。

### Changed — テーマの生成の「種を決める段」で、総説どうしの待ちを重ねた（#1152、#570）

- 前の総説を OpenAlex で対応づけている間に、次の総説の参考文献を S2 から取る。S2 は 1 本の列のまま。同じ応答なら家系図もキャッシュも同じ。見込みは中央値で約 14 秒（計算。本番では未計測）。`PAPERPILOT_SEEDS_OVERLAP=off` で止められる。
- `--result-json` に arXiv の要求ごとの時刻（`arxiv_requests`、数字だけ）を足した。公開するファイルは変わらない。

### Fixed — 引用先が相手ではない文・観察だけが違う文を「対比」にしない、引用文は手がかりの語を残して切る（Refs #1123）

- 「In contrast to（引用の無い手法の種類）, our approach … from the clip-high trick (B)」のように、B が取り入れた部品の出典だと分かる文と、「Unlike X, we observe no … growth」のように測った結果の変化だけが違う文を、「対比」の根拠にしない。この印が無い文と、否定や instead などがある文（Mixture of Experts の監査済みの 2 本など）は「対比」のまま。
- 別の名前の手法との対比だったので外した「対比」（R2-87）の代わりに、要旨などから「発展」を付けない。
- 引用文を 240 字に縮めると手がかりの語かその相手が隠れる強い線では、その語の周りを残す（V* → FOCUS の「unlike the SEAL [38] technique」）。関係・証拠のハッシュ・公開済みのデータは変わらない。
- #1134 のレビューの残り: 構造の split・別の節に隠れた手法の違い・結果が手法の発見を述べる文は「対比」のまま残し、引用先の要旨の名前は、自分の名前として出る時だけ数える。
- 公開中の「対比」60 本は全部、公開した時と同じ全文で前の規則と比べた。公開中の線で変わるのは NeurIPS 2025 の DAPO → RLPR と DeepSeek-R1 → d1 の 2 本だけで、弱い → 強いは 0。直るのは NeurIPS 2025 の作り直しの後（元になる論文の順位も取り直すので、ほかの線も変わり得る）。
- 関門のコードの組が変わるので、マージの後に Container の配備が要る（設計 41 R2-90）。

### Changed — Cloudflare で作るテーマの、公開の前の待ちと二重の確かめを無くした（#1151、#570）

- 待たせない依頼は「確かめだけ」を省き、公開の仕事が同じ検査を最初の書き込みの前に 1 回だけ行う。検査は減らしていない。待たせる依頼と練習は今までどおり。
- develop が先へ進んでいたら、commit を作る前に断る。V の土台が依頼の記録と違うときも断る。断った依頼は今までどおり GitHub で作る。
- 証の食い違いは、公開の仕事が断るので、経路を止める遮断器も開くようになった。
- 公開の仕事と事前の確かめの読みを、同時 6 つまで並べた。生成が終わった後は、関門の終わりを 2 秒ごとに見る。
- 見込みは約 25 秒（公開の仕事と事前の確かめの分、約 10 秒は推定）。Worker だけの変更で、Container の配備は要らない（設計 57 §19.9.18）。

### Added — 学会カタログに EMNLP 2026（2,704 本、#1145）

- ACL Anthology の本会議の論文 2,704 本を、題名・著者・要旨（CC BY 4.0）・リンクつきで足した。カタログは 14 学会・43,555 本になる。Findings・Industry Track・デモは、これまでの ACL・EMNLP と同じく載せない。家系図はまだ無い。
- ACL Anthology の収集器が、論文に付いたコードへのリンク（`<url type="resource">`）を論文の ID と読んで止まるのを直した。
- 他の学会の論文・ID・家系図と、テーマの品質の判定は変わらない。表示文のファイルが関門のコードの組に入っているので、マージの後に Container の配備が要る。

### Fixed — 依頼の進み具合の棒が 98% 付近で止まって見えないようにした（#1143）

- 棒の配分を Cloudflare の経路の実測に合わせた（公開の段は約 1 分ではなく 6〜8 分）。段の判定と依頼の流れは変えていない。

### Changed — 新しいテーマを確かめる側の Container を速くした（#1150、Refs #570）

- 確かめる側だけを 4 vCPU（`standard-4`）で起こす。作る側は 2 vCPU のまま。CI の同じ image の比べでは、公開の前のテストが 6〜14 秒縮んだ。本番ではまだ測っていない。テストの数と合格の条件は同じ。
- 版の中身を、合格の後に 6 本ずつ並べて送る。目録を最後に書く順は同じ。
- 費用は月 100 件で約 $0.3 増える見込み。自動の経路の 1 回の上限を 20 分から 14 分にしたので、上限まで動き続けた最悪は月 約 $14.5 で、今までの約 $15 を超えない。14 分を過ぎた依頼は GitHub で作る。
- 関門のコードの組に入るファイルが変わるので、マージの後に Container の配備が要る。配備までの新しい依頼は GitHub で作る。

### Changed — 新しいテーマの依頼を全部 Cloudflare で作る（2026-12-31 23:34 JST、#1108）

- オーナーの承認を受けて、本番の KV `theme_route` を `{"v":1,"mode":"cloudflare"}` にした（コードの変更は無い）。鍵が無い・読めない・形が違うときは、今までどおり GitHub。
- 切り替え後の最初の依頼 Knowledge Graph Embedding は、人の手なしで、受付から見えるまで 13 分 22 秒（`2b41d605`）。失敗したときの引き継ぎ・公開の後の拡張版・配信（`pages.yml`）は GitHub Actions のまま。
- README・設計 40・設計 57 §19.9・手順書を、今の状態に合わせた。

### Fixed — データや評価だけの違い・「できない」という断りを「対比」にしない（TransH → TransR など。Refs #1123）

- 「our data set is …, different from the ones in [X], the evaluation results cannot be compared」のように、違うのがデータセットや評価の条件だけの文と、「While we do not have the computational resources … to run the full experiment from [X], we believe …」のように、実験ができないことを断るだけの文を、「対比」の根拠にしない。同じ文に手法の違いも書いてあれば、今までどおり「対比」のまま。
- 公開中の 21 テーマと学会の家系図で変わる線は 1 本（Knowledge Graph Embedding の TransH → TransR が「引用」になる）。弱い → 強いは 0。公開中の線は、Knowledge Graph Embedding の作り直しで直る。
- 「Unlike ByteNet, we … because … [11]」の [11] が ByteNet 自身の論文で、題に名前が無い時、要旨に名前があれば「対比」のまま残す。公開中で変わる線は無い。
- 関門のコードの組が変わるので、マージの後に Container の配備が要る（設計 41 R2-89）。

### Added — 承認待ちの回が ACL Anthology に出たら 1 回知らせる（#1132）

- 学会の見張り（週 1 回）が、取得元が ACL Anthology の承認待ちの回について一覧ページの有無を確かめ、出ていれば承認コマンドつきで 1 回だけ Issue にコメントする。投稿に失敗した分は次の回に出し直す。自動の収集・公開はしない（設計 52）。

### Security — ws を overrides で 8.23.4 に（Dependabot #62〜#65、#1135）

- `wrangler` → `miniflare` 経由の `ws@8.23.0` を、root の `pnpm.overrides` で 8.23.4 に上げた（DoS 4 件: GHSA-8862-65x6-997w・GHSA-25qv-j4h4-x525・GHSA-w7p6-25gg-jppr・GHSA-rx28-c24h-x234）。`ws` を使うのは手元と CI の `wrangler dev` だけで、サイトと本番 Worker の束には入らない。
- `package.json` と `pnpm-lock.yaml` は関門のコードの組に入っているので、マージの後に Container の配備が要る。

### Changed — 家系図の依頼の目安を「10〜15 分」に（Refs #1108）

- 入力欄の説明・受付のメッセージ・待つ画面の目安を「多くの場合 8〜12 分」から「多くの場合 10〜15 分」にした。依頼から見えるまでの実測は、GitHub の経路が 10 分 57 秒と 11 分 30 秒（新しい分野の最近の 2 件）、Cloudflare の経路が 11 分 47 秒・13 分 7 秒・14 分 49 秒（2026-12-31 の 3 件、人の待ちを除く）。
- 「通常より時間がかかっています」は、経過 13 分ではなく 16 分で出す。最大 40 分の案内と、画面の打ち切り 50 分は変えない。
- 手順書と設計に `canary` 3 件の結果を書き、手順書に、強い関係と同じ題の論文を先に見る命令・作り直した版も読むこと・slug を KV の読み戻しで確かめることを足した。どの依頼が Cloudflare へ行くかは変えていない（鍵は `github`）。

### Fixed — 比べた相手ではない論文に「対比」の線を引く（Deep Back-Projection Networks → EDSR。Refs #1123）

- 「Unlike the original DenseNets, we avoid … because … [30]」の [30] のように、比べる相手の名前が別に書かれていて、引用が理由の出典にすぎない時は、「対比」にしない。相手が引用先かもしれない時は、今までどおり「対比」のまま。
- 公開中の 20 テーマと学会の家系図で変わる線は 1 本（上の線が「引用」になる）。この範囲では、弱い → 強いは 0（データセット/ベンチマーク論文などが端点の組では、起こり得る。設計 41 R2-87）。公開中の線は、Image Super-Resolution の作り直しで直る。
- 関門のコードの組が変わるので、マージの後に Container の配備が要る（設計 41 R2-87）。

### Fixed — 基礎文献の一覧の型が広すぎて、狙っていない論文にも「発展」の線が付く（Refs #1122）

- 題名の先頭だけを見ていた 9 型を題の全体に合わせ、狙いの論文に当たらない `^DenseNet:` を消した（31 → 30 型）。新しく当たる題は無い。
- 公開中の線は変わらない。公開前の練習の 1 本だけが外れる（設計 41 R2-88）。

### Docs — 訪問者の依頼を自動で Cloudflare に流す経路の手順書（Refs #1108）

- `docs/migration/p5-runbook.md` に、始める前の確かめ・戻す練習・`canary` 3 件・全部に開く・最初の 1 週間・GitHub に戻す・遮断器・サイトに出ないとき・止まった行・止める一覧つきの取り下げを足した。書いただけで、鍵も本番も変えていない。
- 古くなった記述を直した: 公開の前に全部のテストを流す手順は練習済み、`/api/health` の欄、Cron は 2 本、取り下げたテーマの再依頼は止める一覧で止められる（`docs/policy/takedown.md` も）。

### Fixed — 新しい経路を試す前に直すと決めた、レビューの低い指摘（Refs #1108）

- **訪問者の依頼の扱いは変わらない。** KV の鍵 `theme_route` は入れていない。鍵の読み取りが 2 秒で終わらなければ `github` と読む（今までは、KV が固まると受付も固まった）。
- 公開の仕事が「証や中身の食い違い」で断ったら、理由の種類によらずすぐ知らせる。やり直しを使い切ったときも最後の理由を残す。運用者の公開でも、失敗の知らせにその理由が出る。`rules.ts` の断る理由は全部、すぐ知らせるかどうかをテストの一覧で決める。
- 公開の後の作り直しと、GitHub へ渡す起動は、起こす前に台帳へ印を書き、2 分は同じものを起こし直さない。
- `pages.yml` が緑でもサイトに出ていなければ、5 分後に 1 回だけ流し直す。公開の後の `tests.yml` の結果が最後まで分からなければ知らせる（Workflow が死んでいれば見回りが見る）。
- `release` は、見回りが引き取った依頼と、A の開始から 28 分を過ぎた依頼を断る。テストの run を読めないときは、短い理由をログに残す。
- この経路の GitHub への呼び出しに 20 秒の上限を付けた。`pages.yml` が 2 回落ちたときの知らせは 1 通にした。遮断器を閉じた知らせは、新しい Issue を作らない（`alert.yml` の `status=note`）。

### Added — `GH_DISPATCH_PAT` で要るものが読めるかを確かめる運用者の route（Refs #1108）

- `POST /api/theme-route/pat_check`（`PUBLISHER_TOKEN`）。`{}` は読むだけ。`{"start_tests":true}` のときだけ develop の `tests.yml` を 1 回起こす。ほかのワークフローやブランチは起こせない。

### Added — 訪問者の依頼を新しい経路に回す受付（スイッチは入れていない。Refs #1108）

- **今は何も変わらない。** KV の鍵 `theme_route` が無い・`github`・読めない・形が違うときは、GitHub への要求も答えも今と 1 バイトも違わない。鍵はだれも入れていない（design 57 §19.9.14 の PR 6 の後半）。例外は 1 つで、台帳が答えないときだけ下の `new_only` が付く。
- 鍵が `canary` か `cloudflare` のときだけ、台帳が 1 回の操作で行き先を決める。Cloudflare なら Workflow を作る。ほか（別の依頼や練習が動いている・上限・遮断器・一覧に無い・台帳が答えない）は GitHub へ、`new_only=true` を付けて流す。Workflow を作れなければ、前半で作った「渡す」関数を 1 回呼ぶ。
- 台帳が答えないときは、鍵が無くても `new_only=true` を付ける（公開されたばかりのテーマを作り直さないため）。
- `canary` の待ち: `verified` で止まり、運用者が `POST /api/theme-route/release {request_id, tests_run_id}` で放す。コードが見るのは、`tests.yml` の手動の run が全部緑か、その commit の親が T だけか、木が「T にこの版のファイルを載せたもの」とちょうど同じか。A の開始から 30 分で放されなければ GitHub へ渡す。`"hold": false` なら待たない。

### Changed — 状態の API と待つ画面（台帳の行がある依頼だけ。Refs #1108）

- 行のある依頼は台帳の読み取りの上限に数えない（同じ ID は 3 秒に 1 回まで）。読み取りの失敗と、上限に当たったことを記録する。
- 「作り直しています」は、作り始めた後で渡したときだけ出す。その間は「目安 8〜12 分」を隠す。
- 緑で終わったのに何も書かなかった run は、見回りが develop を見て行を閉じるまで失敗と言わない。閉じた後はすぐ失敗と言い、すぐ頼み直せる。

### Added — 訪問者の依頼を公開・GitHub へ渡す・サイトに出るまで見届ける部分（まだどの依頼も通らない。Refs #1108）

- **訪問者の依頼の扱いは変わらない。** 受付（`POST /api/themes`）には触れていない。台帳に訪問者の行を作る呼び出しは、まだどこにも無い（design 57 §19.9.14 の PR 6 の前半）。
- 公開: `applying` の行だけ、公開の仕事を 1 step に 1 回呼ぶ。step の自動のやり直しは 0 で、次は 60 秒後の別の step。落ちた答えは「失敗」と読まず、Publisher に聞く。
- GitHub へ渡す: Workflow も見回りも同じ関数 1 つ。直前に develop の先端を読み、テーマがあれば「サイトに出るのを待つ」、別名なら案内、止める一覧にあれば断る、読めなければ待つ。起こす前に同じ依頼の run を探し、検索の失敗は「無い」と読まない。起動には必ず `new_only=true` を付ける。
- サイトに出るまで: 一覧に出たら `visible`。`pages.yml` が 5 分起きなければ 1 回起こし、落ちたら 1 回だけ流し直す。2 回落ちるか 30 分たてば「止まった」印・遮断器・`alert.yml`。Workflow が死んでも、見回りだけで同じ所まで進む。
- 渡した先の run が終わったら、行を「サイトに出た・develop にだけある・別名・断る・失敗」に進める。緑の run を「サイトに出た」とは読まない。何も書かずに終わった依頼は `failed` になり、すぐ頼み直せる。
- 公開の後: 今の `upgrade` と同じ条件で、作り直しを 1 本だけ頼む（`new_only` なし）。`tests.yml` を流し、落ちたら遮断器を開く。Workflow が先に死んだら、この部分が抜けたと知らせる。
- Publisher: 失敗したら GitHub へ渡る依頼に印を付け、人を呼ぶ知らせ（`prod_request_failed` など）を出さない。証や中身の食い違いは、今まで通りすぐ知らせる。印は依頼を記録する時だけ付き、運用者の route からは付けられない。印のある依頼は、`PUBLISHER_ENABLED` を **DO の側で**、記録・引き受け・develop の更新の直前に見る。
- 遮断器を運用者が閉じたことも 1 回知らせる（開いた知らせが出ていたときだけ）。

### Fixed — 本番の公開で、`prepare_commit` の答えだけが失われると依頼が片付かなかった（Refs #1108）

- 依頼は失敗で閉じ、版は `committing` のまま残っていた。次の回が develop を見て決めるように、依頼を待たせる。運用者の公開にも効く。

### Added — 依頼を Cloudflare で最後の確かめまで進める Workflow・見回り・公開しない練習の route（公開も GitHub への起動もできない。Refs #1108）

- **訪問者の依頼の扱いは変わらない。** 受付はこの道をまだ使わない。起こせるのは運用者の `POST /api/theme-route/rehearsal/start`（`PUBLISHER_TOKEN`）だけで、`publish: false` はコードに書いてある。本文にテーマ名のほかの欄があれば断る。
- Workflow（`ThemeRouteWorkflow`）は、事前の確かめ → A と V を起こす → 10 秒ごとに見る → 公開の確かめだけ → 止める → 行を閉じる、で終わる。GitHub へ渡す場面は `would_hand_over` と記録するだけで、何も起こさない。Worker の出し直しなどで途中の段が切れても、続きから動く。行を引き取られた Workflow は、何も止めずに終わる。
- 見回り（2 本目の Cron、5 分ごと）は、10 分のあいだ動きの無い練習を引き取り、Workflow を終わらせ、Container を止めて行を閉じる。遮断器が開いたら `alert.yml` で 1 回知らせる。台帳に「知らせた」と記録できないときは、KV に覚えて、同じ知らせを 6 時間は繰り返さない。動くたびにログを 1 行残す。
- 練習の行は台帳の中で別の名前を使い、「公開」や「GitHub へ渡す」の状態にはなれない。訪問者の件数の上限も数えない。同時に開ける依頼は、訪問者と合わせて 1 件。練習の番号を訪問者の形にして `GET /api/themes/status` などに渡しても、練習の行は見えず、動かせない。
- 毎日の見張りに、止まった行・1 時間より古い開いた行・開いた遮断器を足した。
- 台帳: 遮断器を開く内部の op `trip` は、同じ原因（理由と、依頼か run の番号）では 1 回しか開かない。見回りが同じ失敗を見続けても、知らせは増えず、運用者が閉じた遮断器も開き直さない。`trip` の 4 つの理由は「止まった」印では受けない。知らせの Issue に書く理由は、コードが記録したものだけ。
- 本番 Worker に Workflow の binding と、pipeline の `RoutedRuns` への service binding が付いた。design 57 §19.9.3・§19.9.14、D-57-48。

### Added — 毎日の仕事は、毎日の Cron でだけ動かす（Refs #1108）

- 本番 Worker は、毎日の Cron（`30 0 * * *`）のほかの Cron を記録だけして無視する。2 本目の Cron を足した後に前の版へ戻しても、毎日の仕事が何度も動かないようにする。今の動きは同じ。

### Added — 依頼の状態を台帳からも答え、画面の言葉を足した（今の依頼の見え方は同じ。Refs #1108）

- `GET /api/themes/status` は先に依頼の台帳を見る（design 57 §19.9.9 の PR 4、D-57-56）。行が無い・読めない・2 秒で答えない・GitHub の依頼の行なら、今までと同じ GitHub の run の検索で答える。今はこの場合だけなので、訪問者への答えは変わらない（`status-today-1108.test.ts` で固定）。
- 台帳の依頼は、今の画面が読める `status`・`conclusion`・`stage` に、言葉を選ぶための `notice` を足して返す。経路の名前・理由・run の ID・台帳の中身は返さない。前から開いていた画面でも、段が進むか、終わりの表示になる。
- 画面の言葉: 作り直し中、公開の準備で止まった、同じ内容のテーマが公開済み（リンク付き）、現在公開していない（問い合わせ先付き、理由は書かない）。止まった依頼には再試行を出さない。
- GitHub へ渡した run が落ちた・何も書かずに終わったときは、develop の一覧にそのテーマがあれば「公開の準備」とする。一覧が読めない間と、一覧の写しが古いかもしれない 6 分の間は、失敗と決めない。
- 1 つの Worker が台帳を読むのは 10 秒に 60 回まで（枠を数える DO と同じ物を使うため）。超えた分は今までの検索で答える。
- 止める一覧のテーマを受付で断る文を「このテーマは現在公開していません。」にそろえた（一覧は空なので、今は出ない）。

### Fixed — Cloudflare へ自動で流す 3 つの部品を、つなぐ前に直す（まだどれも使っていない。Refs #1108）

- `new_only` の run をやり直した（2 回目以降の試行）とき、develop にもうテーマがあれば赤で終わる。生成の前と promote の両方。前の試行が push だけして公開の前に落ちたテーマを、「出た」と読み違えないため。1 回目は今まで通り緑。
- `RoutedRuns`: 上限の 20 分や停止の後に起動した Container も、開始から 90 分まで見張って止める。数えてから 30 分を過ぎた依頼は断る（`request_expired`）。数える前に来た停止を 7 日覚える。A の後で V の slot がふさがっていたら `retryable: true`。効くのは次の Container の配備から。
- 遮断器の知らせ: 最後に知らせた番号を台帳に残す。`breaker`・`state` の `alert_due` と、内部の op `breaker_alerted`。答えが失われても、見回りが後から知らせられる。
- 自動の「止まった」印は、もう印のある行には何もしない。閉じた記録（`route:closures`）が壊れていても行を閉じられる。
- `/api/health` から `theme_route_breaker` を外した（だれでも呼べる口から、枠を数える DO を読まない）。遮断器は運用者の `/api/theme-route/state` で見る。`theme_route`・`theme_route_key` は残る。

### Added — 依頼の台帳・行き先の鍵・遮断器・件数の上限と、運用者の route（まだ依頼の受付からは使わない。Refs #1108）

- 新しいテーマを Cloudflare で作るための台帳を `QuotaCounter` の DO に足した（design 57 §19.9 の PR 3）。**依頼の扱いは今までと同じ**: 受付はこの台帳も鍵も読まない。行・答え・GitHub に送る本文は `today1108.test.ts` で固定した。
- 行き先の鍵 `theme_route`（KV）は、無い・読めない・形が違うときは全部 `github` と読む。上限は 1 日 10 件・1 か月 100 件（UTC）で、超えた分は断らずに GitHub へ流す。
- 台帳の書き換えは、読んだときの値と同じときだけ通る。「止まった」印を付けると、同じ書き込みで遮断器が開く。閉じられるのは運用者だけで、理由を残す。
- 運用者の `/api/theme-route/*`（`PUBLISHER_TOKEN`）: 一覧、遮断器の開閉、動きの無い行に印を付ける、印の付いた行を閉じる。
- `/api/health` に `theme_route`・`theme_route_key` を足した。KV が答えなくても、ほかの欄と 200 は変わらない。

### Added — pipeline の Worker に、決まった形の組だけを起こす内部の入口 `RoutedRuns`（まだだれも呼ばない。Refs #1108）

- service binding からだけ呼べる名前つきの entrypoint。URL は無く、結ぶ Worker もまだ無いので、依頼の扱いも本番も変わらない。できるのは、A と V の組を起こす・状態を見る・止める、の 3 つ。受けるのは依頼の ID・テーマ名・develop の commit と木の id だけで、ほかの欄があれば断る。
- 止める操作は run を名指しし、slot に別の run があれば何もしない。1 日 10 組（UTC）を起こす前に数え、同じ依頼は 1 回だけ数える。上限の時間はこの入口の run だけ 20 分で、運用者の run は 90 分のまま。
- `pipeline-deploy.yml` が、配る commit を Worker の var `PIPELINE_IMAGE_COMMIT` に書き、入口がそれを返す。
- 運用者の `/api/pipeline/*` は今まで通り `PIPELINE_ENABLED` と token が要る。design 57 §19.9.6、D-57-51〜53。効くのは次の Container の配備から。

### Added — develop にもうあるテーマを二重に公開しない入力 `new_only` と、公開を止めるテーマの一覧（どちらもまだ使っていない。Refs #1108 #1091）

- `theme-on-demand.yml` の入力 `new_only`（既定 false）。true なら、develop にそのテーマ（ディレクトリか `themes-manifest.json` の行）があるとき、何も書かずに成功で終わる。生成の前と、promote の各回で先端を取り直した直後に見る。目録が読めなければ「無い」とせず失敗にする。`cpu-retry` は引き継ぎ、2 つの追いかけ（`expand-`・`arxiv-rebuild-`）には渡さない。今は、だれも渡さない。
- `data/config/theme_suppressions.json`（空）。slug の sha256 と日付だけの一覧で、載ったテーマとその別名を、受付（Worker に同梱）・promote・Cloudflare の公開の直前（どちらも develop の先端）で断る。読めなければ公開しない。足し方は `data/README.md`。
- 入力が無く一覧が空なら、生成・公開・受付の答えは今と同じ。テーマの名前の規則は `@paperpilot/core/theme-names` の 1 か所にまとめた。
- 関門のコードの組が変わるので、次に Container で公開する前に Container の配備が要る。

### Added — 新しいテーマの依頼を Cloudflare へ自動で流す設計（docs だけ。Refs #1108）

- design 57 §19.9 と D-57-47〜59（案）。切り替え（既定は GitHub）、Workflows の段取り、二重に公開しない守り（develop の先端だけが決める。GitHub の run に入力 `new_only`）、費用と件数の上限、取り下げたテーマの再依頼、失敗の表、受け入れテスト、本番に入れる手順と戻し方、PR 7 本の分け方。
- この段では依頼から見えるまでの時間は短くならない（見込み 約 12〜13 分）。コード・スイッチ・公開の基準・公開データは変えていない。

### Changed — 本番の公開の手順に、公開の前に全部のテストを流す段を足す（runbook だけ。Refs #1094）

- 確かめだけと `apply` の間で、V が作ったファイルを T に載せた使い捨てのブランチで `tests.yml` を手で流す。差分が `plan.changed` と完全に同じで親が T だけのときだけ流し、`test`・`system` とも成功したときだけ `apply` の命令が送る。
- 落ちたときと、A の開始から 30 分を過ぎたときの行き先を書いた。影の版での通しは未実施（所要時間は見込み）。

### Fixed — まとめた ID への引用のつなぎ替えが、論文を見る順番で変わる（Refs #1089 #1085）

- 直接の引用を全部見た後に、まとめてつなぎ替える。同じ年の 2 本が互いに引用していて、片方がまとめた ID への引用のとき、見る順番で辺の向きが変わり得た。今は直接の引用から出た辺がいつも勝つ。関係の分類規則と公開の基準は同じ。公開データは作り直すまで変わらない。
- 関門のコードの組が変わるので、次に Container で公開する前に Container の配備が要る（設計 41 R2-80 の続き）。

### Fixed — 品質表の freshness が、as_of より 1 秒未満後の generated_at を stale とする（Refs #1097）

- `freshness()` が as_of と generated_at をミリ秒のまま比べ、as_of（秒切り捨て）より 1 秒未満後の generated_at を「未来」として stale にしていた。`timestamp_not_future`（R2-34）と同じ規則で両辺を秒に切り捨ててから比べる。最初の本番公開（as_of 2026-12-28T16:40:55Z）で Federated Learning の行だけが stale になり、トップページの棚に「更新確認が必要」が出ていた。品質表を同じ as_of で作り直し、その 1 行を直した。

### Fixed — 公開で集計の日付が進むと落ちるテスト（Refs #1094）

- `gate.test.ts` の時計を、本物の集計の表の `as_of` の 1 日後にする。固定の 2026-12-20 を公開データの日付が追い越し、`pages.yml` が止まっていた。確かめる中身は同じ。

### Changed — 本番の公開を、運用者の公開の仕事にだけ開く（merge が開ける操作。Refs #1082）

- `POST /api/publisher-jobs/prod-publish` の `apply: true` が、develop にまだ無いテーマを 1 件公開できる。既定は今まで通り確かめだけ。Publisher の DO が prod を受けるのは、この仕事の 3 つの操作（公開の依頼の記録・その依頼の受け取り・その lease での commit の確かめ）だけ。
- 本番のロールバック・取り込み・作り直し・指し先の公開の読み・Pages Function は断ったまま。影の答えと記録は同じ。
- 閉じるのは 1 手（この PR の revert か `PUBLISHER_ENABLED` を外す）。途中の依頼がどう終わるかを runbook の表とテストに書いた。
- runbook: 通し練習 A で分かった 5 つの直し。design 57 §19.8.11、D-57-45。
- 本番の戻し方を「git が先」に変えた（オーナーの決定、2026-12-28、D-57-46）: develop で App の commit を revert するか、集計が後で変わっていれば取り下げの PR を出し、いつもの `pages.yml` で出し直す。練習 B は行わず、公開の前提から外した。`pages-rollback.yml` は直してあるが本番では未確認の予備として残す。
- runbook に、revert できるかの見分け方、出し直しの確かめ方、時間の見込み、戻すときに止まる所（取り下げの途中のテーマの依頼・同じテーマの再依頼・Publisher の記録）を書いた。

### Fixed — データセットの名前の「Extended」を、「発展させた」という言葉と読み違える（LEAF → FedProx の誤った「発展」。Refs #1092）

- 「Federated Extended MNIST」のように、固有名詞の一部として大文字で書かれた Extended は、「発展させた」の手がかりとして数えない。文頭、題名の書き方の見出し、「We Extended」「our Extended」、すべて大文字の文、小文字の extended は、これまでどおり手がかりにする。
- 公開中の家系図の引用文と、手元の引用文の記録では、変わるラベルは 0。公開しない練習の Federated Learning の 1 本（LEAF → FedProx）が「引用」に変わる。弱い → 強いは 0。
- 「使っているだけ」と読めた文が、名前の規則（下の #1085 を含む）で手がかりを失った時に「対比」へ変わる道をふさいだ。
- 関門のコードの組が変わるので、マージの後に Container の配備が要る（設計 41 R2-86）。

### Fixed — 別の論文の長い名前を、引用先の名前と読み違える（R-CNN → RetinaNet の誤った「発展」。Refs #1085）

- 「a variant of Faster R-CNN from [39]」の中の「R-CNN」を引用先の R-CNN と読み、RetinaNet が R-CNN を土台にしているとしていた。引用文の中で別の番号が付いている長い名前（「Faster R-CNN [3]」「Mask R-CNN [5]」）は、引用先の名前として数えない。
- 弱い関係を強くはしない（弱い → 強いの道が 1 つ残っていたので #1092 でふさいだ）。ただし、誤った「対比」が消えて別の根拠から「発展」に変わることも、誤った「発展」が消えて別の根拠（同じ文・別の引用文・要旨）から「対比」に変わることもある（#1089）。公開中の強い関係（引用文つき 123 本）と、手元の引用文 3,675 組では、変わるものは 0。
- 関門のコードの組が変わるので、マージの後に Container の配備が要る（設計 41 R2-85）。

### Fixed — まとめた論文の「消えた方の ID」だけを引用した辺が落ちる（Refs #1085 #706）

- 会議版と arXiv 版を 1 つにまとめた後、まとめられた側の ID だけを引用している論文の辺が入らなかった（Object Detection の Fast R-CNN → YOLO9000）。この build がすでに規則でまとめて記録した組（`version_merges`）だけを使い、消えた ID への引用を残った論文につなぐ。新しく「同じ論文」と判断することは無い。
- 逆向きの辺がすでにある時と、残った論文が引用する側より新しい時はつながない。公開データは作り直すまで変わらない。
- 関門のコードの組が変わるので、マージの後に Container の配備が要る（設計 41 R2-80 の続き）。

### Fixed — 新しいテーマに同じ論文が 2 つ入る（著者 1 人の短い題名。Refs #1081 #706）

- Object Detection の「Fast R-CNN」（会議版と arXiv 版）がまとまらなかった。短い題名の規則は姓が 2 つ以上一致することを求めるので、著者 1 人の論文は必ず外れていた。題名が完全に同じで、ただ 1 人の著者の姓と名が一致し、年の差 1 以内、arXiv id が片方だけ、もう片方に出版社の DOI があるときだけまとめる（`short-title-solo-author-v1`）。
- 公開前の検査（data-only の検査と Container の関門の G2）が、変わったテーマに同じ論文が 2 ノード残っていたら止める。確かな根拠（同じ arXiv id か DOI、または同じ題名と著者の錨）がある組だけで、題名だけが同じ組や改題された版らしい組は警告にとどめる。公開中の 16 テーマに、止まる組は無い。
- 関門のコードが変わるので、マージの後に Container の配備が要る（設計 41 R2-80 の続き）。

### Changed — 練習 A・B の前の runbook の守り（文書だけ。Refs #1067 #1077 #1079）

- 本番を変える命令と消す命令は、変数が空・承認の後の手打ちが無い・枝が違うときに動かない。練習 B は起動を 1 行に分け、marker を 5 分見て決め、記録のやり直しに条件を付けた。
- サイト全体の戻しの印を「直した（#1078）が、練習 B に合格するまで未確認」に変えた。戻した後は、まず develop を直すか公開を止める（#1079）。

### Fixed — 通し練習の前の最後の直しと、最初の本番の公開の手順書（本番は閉じたまま。Refs #1067 #1073）

- 公開済みの依頼を、最後の答えが失われただけで失敗と知らせない。帰せない失敗の後ろで 30 分待った時も、公開済みか、develop に載った（かもしれない）本番の依頼は失敗にしない。待ちの答えに本当の原因の符号（`github_401` など）を添える。
- 見張りの Issue に、失敗で終わった本番の依頼（1 依頼 1 件）、develop に載ったのに修復が断った commit、目録より先に載った commit を 1 回ずつ出す。影の知らせは変えていない。
- 本番の公開は、`themes-manifest.json` にだけあるテーマと、公開済みテーマの別名（`data/config/theme_aliases.json`、つなげた形、末尾の s）も断る。略称の全部は載っていないので、確かめだけの答えに公開済みテーマの一覧を足し、人が見比べる。
- 確かめだけの答えに、ほかの仕事の lease と本番の止まっている印を足す。`apply` は始めと終わりを log に残す。
- runbook: 通し練習 A（直した手順）と、最初の本番の公開（やり直し・取り下げ・全体の戻しまで。開ける PR まで動かない手順と、#1077 が直るまで動かない全体の戻しに印）。design 57 §19.8.10。

### Added — 本番に公開する仕事の運用者の入口（既定は確かめだけ、本番は閉じたまま。Refs #1073）

- `POST /api/publisher-jobs/prod-publish`（`PUBLISHER_TOKEN`、`PUBLISHER_ENABLED` が無ければ 404）。既定は確かめだけで、本番の channel が閉じていても、影の R2 と GitHub を読んで、証・新しさ・変わるファイルを答える。DO・R2・develop には何も書かず、答えはいつも `ok: false`。`apply: true` は、閉じている間は外を 1 回も呼ばずに断る。1 回の呼び出しで仕事を 1 回だけ動かす。
- 公開は develop にまだ無いテーマだけ（D-57-41）。登録の前（T）と develop の更新の直前（develop の先端）に GitHub の木で確かめ、読めなければ更新を送らない。
- 影の仕事の `claim` は影の item だけを取る（要求の本文が `{}` から `{"channel": "shadow"}` に変わる。影の答え・順番・記録・知らせは同じ）。
- CI の束の確かめは、ビルドした Worker を動かして、閉じている間は公開の仕事が何も書けないことを見る（design 57 §19.8.9）。

### Fixed — 本番を開ける前に直すと決めた残り（公開とロールバックの仕事。本番は閉じたまま。Refs #1067）

- 公開の仕事: develop に載ったかもしれない版がある間は、App の token が取れない・DO の答えが無い・lease 切れが続くときも、失敗にせず待つ（前は 3 回で `job_failed`）。
- 捨てた commit が後から develop に載った知らせと、片付かない commit の知らせ（`prod_commit_unresolved`）が、見張りの Issue に 1 回ずつ届く。後者は DO の中では 6 時間ごとに繰り返すが、Issue には繰り返さない。見張る 24 時間は捨てた時から数える。
- `driveProdPublish` の `request`: 途中の 5xx を「記録なし」、待ちの上限での失敗を「待ち」、切り替えの後を「未完」と言わない。答えが一度も無いときは `unknown`。
- ロールバックの仕事: 戻すテーマのファイルを人や bot が後から直していたら、上書きせず `stuck` で止まる。`rollback` に `expected_pointer_version_id`（任意）を渡すと、計画の後に指し先が動いていたら 409 `pointer_version_moved`。
- 影の動き・要求・記録・知らせは変えていない（design 57 §19.7.9）。

### Fixed — `pages-rollback.yml` が前の版を断っていた（Refs #1077）

- GitHub は新しい公開が成功すると前の配備の記録を `inactive` にするので、いちばん新しい状態だけを見る検査は、今の版しか受けなかった。`inactive` を読み飛ばし、残った最新の状態が `success` の版を受ける。失敗で終わった版・一度も成功していない版・読めないときは今まで通り断る。
- runbook: 本番で 1 回練習する手順（練習 B）と、戻すときに止まりうる所の表。

### Added — 本番を前の公開版に戻す仕事と Vr の規則（本番は閉じたまま。Refs #1067）

- 段階 4 の prod のロールバックの仕事（`apps/api/src/publisher/prod-rollback.ts`）。影のロールバックの仕事と同じ状態の機械で、develop へは fast-forward の commit だけ。既定は確かめだけ（dry run）。src のどこからも呼ばれず、DO も prod を断る（`prodClosed1054.test.ts` と CI の束の確かめ `prod-rollback-job`）。
- Vr の規則（design 57 D-57-40）: prod の Vr は、戻す先の公開済みの版のバイトそのもの（DO が固定した `files_sha256`）でなければ登録・commit・切り替えできない（`rollback_evidence_required`・`rollback_bytes_not_target` など）。Container の判定は使わない。集計もその版のもの。戻すテーマの外に違いがあれば止まって知らせる。
- 内部の op `prod_rollback_inspect`（読むだけ）。影の動き・要求・記録・知らせは変えていない。落ちたテストの扱いは design 57 §19.7.8。
- runbook: 本番を戻すとき `pages-rollback.yml` と prod のロールバックの仕事のどちらを使うか、`stuck`・`held` の出口（hold の間も動くものだけ。端から端までのテスト付き）。prod のロールバックの記録が終わっていない間の `pages-rollback.yml` は禁止（影の hold は関係ない）。
- レビューの直し（#1069）: develop が途中で動いたら `retry` で計画し直す（3 回で `stuck`、知らせ 1 回）。Vp の後に 2 つ以上の版があるときは悪い版の名指しが要る（409 `bad_version_ids_required`）、外した版のテーマは巻き戻さず `stuck`。途中で止まった仕事の Vr を `unchanged` が閉じ、修復は rebuild を積まない。始める前の計画（`to_version_id`、読むだけ）。

### Fixed — 本番に公開する仕事の待ち・やり直しの残り（#1066 のレビューの low、本番は閉じたまま。Refs #1067）

- 同じ依頼の commit 中・commit 済みの版があるとき、仕事が新しく作り直すのは、その回の develop の確かめ（`ref_observed`）が「develop に無い」と決めたときだけ。確かめが失敗した（GitHub の 5xx・答えが無い・断られた）ときは待つ（`defer`）。前は確かめの失敗を `retry` にし、3 回で依頼を失敗にした。
- 待ち（`defer`）の合計 30 分で、commit 中・commit 済みの版がある prod の依頼を失敗にしない（`code_drift_timeout` を出さない）。片付かないものは今まで通り tick の `prod_commit_unresolved` が 1 回知らせる。
- 答えの分からない develop の更新を、約 5 分（`PROD_ABANDON_MIN_AGE_MS`）より若いうちは「develop に無い」と見ても捨てない（`committing_young`、仕事は待つ）。捨てた prod の commit も 24 時間（`PROD_LANDING_WATCH_MS`）は次の prod の claim が develop と照らし直し、後から載っていたら `prod_abandoned_commit_landed` で 1 回知らせて作り直しを積む。影は変えていない。
- `driveProdPublish` の答えに依頼の行方 `request`（`published`・`failed`・`open`・`not_recorded`）を足した。修復が公開した後の `already_published` は `request: published` で、失敗とも、この回の成功（`ok: true`）とも読めない。
- CI の束の確かめは `--outdir` 全体を見る（分かれた chunk にも閉じた仕事の文字列が無いこと）。

### Fixed — 本番に公開する仕事の、途中で止まったとき・やり直しの道（本番は閉じたまま。Refs #1065）

- develop を動かす要求の答えが分からない（GitHub の 5xx・切断）とき、prod の版を捨てずに commit 中のまま残し、仕事は待つ（`defer`）。次の claim の `ref_observed` で、develop にあれば修復が切り替え、無ければ捨てて作り直す。影（`cf/shadow`）は今まで通り捨てる（共有の `commitVersionWith` の再適用なしの場合だけ変えた）。
- 前の試みが develop を動かした依頼は、証の 30 分の確かめより先に「commit 中・commit 済みの版がある」を見て待つ（仕事の側と DO の登録の両方）。28 分で develop を動かして落ち、31 分にやり直しても失敗にしない。
- commit 中のまま片付かない prod の版を、tick が版ごとに 1 回だけ `prod_commit_unresolved` で知らせる。
- 仕事は自分の依頼の item だけを取る（内部の op `claim_request`、prod の publish だけ、今は `channel_not_allowed`）。別の影の依頼を取って後回しにしない。後回し・待ちの後に同じ依頼をもう一度起こす `driveProdPublish` を足した（仕事と同じく src のどこからも呼ばれない）。
- prod の目録に、どの確かめの run（V）とどの生成の run（A）から来たかを `publisher_provenance` で残す。tick の「公開済み」は prod の版が公開した依頼だけを数える。
- CI の `wrangler deploy --dry-run` の出力に、prod の仕事・driver・develop の client の文字列が入っていないことを確かめる。
- develop の動く頻度を履歴から数え、公開の失敗を減らす案を比べた（design 57 D-57-39、作るのは後）。

### Changed — Container ゲートの G8 を使える CPU の数の vitest worker で回す（Refs #1061）

- Container のゲートだけ、G8 の data test のコマンドに `VITEST_MAX_WORKERS` = 使える CPU（`availableParallelism` と cgroup の上限の小さい方、最大 4）を渡す。cgroup が読めない・2 CPU 未満なら今と同じ vitest の既定（standard-3 では 1）。テスト・順・合格の条件と GitHub の経路は変えない
- 計算の行に `from=cgroup|vitest`、run の要約に `timing.gate_vitest_workers` を残す
- CI（2 CPU・8 GiB の cgroup、本物の image）で G8 が 1 worker の 34.8〜54.9 s から 2 worker の 20.8〜41.7 s へ、runner ごとの中央値で −11.6〜−14.3 s。2 worker の 16 回はすべて pass（本数を記録した 6 回はどれも 979 本）、メモリの最大は 1.89 GiB（design 57 §19.7.6）

### Added — 確かめた版を本番に公開する仕事（本番は閉じたまま。Refs #1058）

- `apps/api/src/publisher/prod-publish.ts`: V（verify の run）が合格した版を、証（`proveVerifyProvenance`）・空の `aggregates_unverified`・新しさの証と一緒に本番向けに登録し、develop へ commit（親は T の 1 つ、fast-forward だけ）して切り替える仕事。状態の機械は影の仕事と同じ DO の op で、commit の順番は影と共有する（影の要求の本文は今と同じ）。develop へ書く client（`prod-commit.ts`）は prod の channel を渡されないと作れず、書き込みのたびにも断る。
- 本番は閉じたまま: 仕事の channel の既定は DO と同じ `STAGE3_CHANNELS`（影だけ）で、src のどこからも呼ばれない。テストだけが channel を差し込んで動かす（env・secret・依頼では開かない）。`prodClosed1054.test.ts` の「証を作る関数を呼ぶ所が無い」の固定は、「呼ぶのは誰からも呼ばれない prod の仕事だけ」の固定に置き換えた。
- #1055 の review の low: develop を動かす直前（`prepare_commit`）にも依頼から 30 分以内・依頼が失敗済みでないことを確かめる。同じ証（V の run）を別の依頼に使えない（`verify_proof_reused`）。変わったファイルの判定で mode も比べる。断ったとき（集計の食い違いを含む）は必ず `job_failed` の知らせが 1 回出る。誰も終わらせない prod の依頼は 30 分 + lease で tick が失敗にし `prod_request_expired` で知らせる。
- 信頼の言い方の訂正（D-57-31）: 証拠にしないのは A（外のデータを読んだ生成の run）の言葉。V の判定と集計は image のコードの出力として信じ、仕事はその版が本当に V のものかを DO の記録から確かめる。
- 本番を開けるときに変える場所の一覧と、途中で落ちたときの表は design 57 §19.7.5。prod のロールバックと Vr の規則（D-57-38）は入れていない。

### Added — pipeline の古い Container image を安全に消す手順（既定は一覧だけ。Refs #1049）

- `apps/pipeline/src/containerImages/pruneCli.ts` と手動の `pipeline-prune-images.yml`。`wrangler deploy` が積む `wrangler-<base36>` の tag を、registry の上限（アカウント 50 GB）に届く前に消すための入口。既定は dry run（残す・消すを名前と digest だけで出す）で、`--delete`（workflow では `delete` 入力）のときだけ消す。
- 必ず残す: 今配っている版の image、新しい 10 版（戻し用）が指す image、新しい 5 tag、同じ digest を指す tag。Container の instance が `inactive` 以外なら何も消さない。一覧が読めない・形が違う・digest が合わないときも何も消さない。1 回に消すのは最大 5 本（既定、上限 20）で、同じ digest の tag は 1 回に 1 本、古い順。消す前にもう一度読んで同じ判断のときだけ進み、1 本ごとの直前にも deploy の run・instance・今の版と戻し用の版の digest を読み直す。1 本でも失敗・拒否したら止まり、その後も残す tag が消えていないかを確かめる（消えていれば ALERT、exit 1）。instance の一覧は最後のページまで読む。戻し用の版の image が tag に無いときも消さない。`--keep-versions` は 5〜10。
- workflow は自分専用の concurrency group `pipeline-prune-images`（`pipeline-deploy` と共有すると、待っている deploy を prune の dispatch が取り消すため）。代わりに CLI が GitHub API で `pipeline-deploy.yml` の run（in_progress・queued・waiting・requested・pending）を読み、1 本でもあれば・読めなければ何も消さない（最初と、1 本消す直前ごと。job の権限は `contents: read` と `actions: read`）。environment と Cloudflare token は deploy と同じで、権限は増やさない。schedule も `pipeline-deploy.yml` からの呼び出しも無い。
- 測定（2026-12-28）: 22 tag、layer の重複を除いて約 8.7 GB（tag ごとの合計 10.3 GB）。新しい tag 1 本は約 405 MB 増える。

### Added — develop への push で pipeline の image と Worker を配る（既定 off、Refs #1043）

- `pipeline-deploy.yml` が develop への push でも動く。対象は image か pipeline Worker の元を変えた push だけ（`docker/pipeline/Dockerfile` の COPY の元と、配備を動かすファイル。公開データ・state・docs だけの push では動かない）。一覧はテストで Dockerfile・ゲートのずれの集合・追跡しているファイルと突き合わせて固定する。
- repo の変数 `PAPERPILOT_PIPELINE_AUTO_DEPLOY` が `on` のときだけ push で配る（無ければ skip。この変更の merge も配らない）。手動の dispatch はそのまま。push では secret を写さない。
- 配る前に、pipeline の Container が動いていないのを Cloudflare の instance の一覧で待つ（最大 100 分。新しい版は動いている run の Durable Object をリセットするため）。配った後に、有効な版がこの run の版で、message が配った commit、image がこの run の digest であることを確かめる。失敗は label `pipeline-deploy` の issue で知らせ、次の成功で閉じる。
- 動いている配備は取り消さず、続けて push されたら最新の run だけが待ち、各 run は始まった時点の develop の先端を配る（最後の配備は必ず最新の develop）。
- review の low の指摘を直した（Refs #1043）: 「動いていない」の判定を名前の完全一致にした（`active`・`stop`・空の状態も動いていると数える）。instance の一覧は最後のページまで読み、読み切れないときは配らない。Container のアプリが一覧に無いときは、Worker 自体が無い（初めての deploy）と分かるときだけ進む。push の run は、運用者の測定の窓（`PIPELINE_ENABLED` が Worker の secret にある間）が終わるまで同じ時間の枠の中で待つ（手動の dispatch は動き、注意書きを出す。名前の一覧が読めないときは push は配らない）。配った後に動いている run が見つかった・一覧が読めないときは、secret の写しのあとで job を失敗にする。知らせはオーナーを @ で呼ぶのを issue を開くときだけにし、続く失敗の書き足しは 6 時間に 1 回まで、github-actions が作った同じタイトルの issue だけを触る。runbook に、変数の比較が大文字小文字を区別しないこと・`wrangler rollback` の前に変数を off にすること・on にする前に要ること（#1049 の掃除、読み取りの確かめの dispatch、prod のチャネルの前の水抜きの印）を足した。

### Changed — Publisher は prod 向けの Container の版を「別の verify の run が確かめた版」だけ受け取る（prod は閉じたまま）（Refs #1054）

- 仮の止め（`CONTAINER_OUTPUT_PROTECTED`）をやめ、出どころの規則に置き換えた。prod の Container の publish の版は、Worker の仕事が影の R2 の DO が書いた記録（V の版と run の目録・`gate.json` の印・V が固定した sha256 で読み直した A の目録・object の中身）と GitHub の T から作った証を付けたときだけ登録・flip・修復に進む。証が無い・印が半分の版は今まで通り 409。影だけの機能・集計の食い違い・ファイルを消す版・縮むテーマ・background の A・依頼と違うテーマ・依頼から 30 分を過ぎた版（遅い V′ も）は断る（design 57 D-57-37）。
- cursor の無い prod のロールバックが「変わらず」で終わるときは cursor を置かず知らせて閉じる。ロールバックの Vr は今は規則の外のまま（prod のロールバックの仕事は後の PR、D-57-38）。
- prod は今まで通り閉じたまま（DO の channel は影だけ、develop への書き込みは commit の client が断る）。それを固定するテストを足した。

### Added — descendants の組を最初から S2 の先読みに渡すスイッチ（既定 off）と、時間の要約の欄（Refs #1037）

- `PAPERPILOT_S2_READAHEAD_EARLY_DESCENDANTS=on` のとき、topic gate の pool（種の被引用の一覧）から descendants の段が見る子を先に予想し（数え・ログ・畳み込みの記録を変えない純粋な計算）、ancestors の walk の前に S2 の参考文献一覧の先読み（#669）へ優先度 2 で渡す。先読みは答えをためるだけで、同じ答えなら `lineage.json`・キャッシュ・数え・警告はバイト一致（off・先読みだけ・早めの先読みで比べるテスト）。既定は off、先読みが動くときだけ、offline の記録・再生では必ず off。
- 優先度: walk 自身の S2 の要求が常に先（lane）。早めの仕事は、いま走る段（優先度 0/1）の仕事が始められる間は始めず、最初の送信の前ならその後に来た仕事に順番を譲る。早めの答えは別の入れ物（最大 6 件）にためるので、いま走る段の入れ物を減らさない。早めの仕事が 1 件あきらめたら、それは捨てて（walk が自分で取る）以後の早めの仕事は始めない。S2・OpenAlex・arXiv の間隔・同時数・やり直しの回数・共有の Pacer は変えない。
- 余分な要求: 予想が外れた子（ancestors の walk が畳み込みや取り込みを変えたとき）の一覧だけ。早めの答えの入れ物の上限で、使われない早めの答えは最大 6 件 ＋ 閉じるときに走っていた 1 件、それぞれ多くは 1 要求（429 のやり直しは `read_ahead_429` に数える）。
- 時間の要約（`timing.cli`）に `arxiv_last_request_ms`・`s2_readahead_used`・`s2_readahead_missed`・`s2_readahead_unused`・`s2_readahead_extra`・`s2_readahead_early_used` を足した。古い Worker は読み捨て、古い image は送らない。要約が 2 KiB を超えるときは、包みが新しい欄から外して送る（要約が丸ごと断られないように）。
- 影の Container の start の本文の `features` に、影だけのキー `s2_readahead_early`（`on`/`off`）を足した。GitHub の workflow はこのスイッチを持たない。A/B の手順は runbook の「早めの S2 先読みの A/B（#1037）」。

### Fixed — 段階 3 PR8f-2 の実地の確認で見つかった preview の確認の直し（Refs #1025、design 57 D-57-33）

- `smoke`・`verify` が、圧縮した応答の弱い ETag `W/"<sha256>"` も強い形と同じに受ける（復号した本文の sha256・目録の key・noindex は引き続き必須、ほかは失敗）。
- 本番の設定の比べで、最初の設定ファイルの配備が project 共通の `build_config.destination_dir` を空から `out` にする変更だけを、予期した変更として表示して通す（ほかの `build_config`・本番の違いは失敗のまま）。D-57-33 と runbook の「本番の設定を変えない」はこの欄について誤りだったので直した。本番の `pages deploy` がすべて場所を明示することをテストで固定。
- 配った後に、影の目録だけ・本番だけの theme の slug を出し、影だけにあれば失敗（`allow_shadow_only_themes` で許す）。
- `ThemeDataServer.handle()` が、答えを作った版の目録の key を答えと一緒に返す（版が切り替わる間の取り違えを無くす）。
- runbook: `stop` は一時の停止で終わりは `cleanup`、実地の結果を実施記録に追記。

### Added — 段階 3 PR8f-2: 影の版を本番とは別の URL（Pages の preview `cf-shadow`）で見る workflow（Refs #1025、design 57 D-57-33）

- 手動の dispatch だけの workflow `cf-shadow-preview.yml`（`deploy`・`stop`・`cleanup`、develop から `confirm: cf-shadow` のときだけ）。preview の束（built site から配るパス P のファイルを除いたもの、P から作った `_routes.json`、Function、Pages の設定）を repo の外の一時ディレクトリで作り、`--branch=cf-shadow` で配る。binding（影のバケット `RELEASES`、本番 Worker の entrypoint `PublisherPointer` への service binding）と `PP_THEME_FUNCTION=shadow` は設定の `env.preview` にだけ置く。
- 本番が変わらないことの証: 配る前に Pages の project を読み（binding の名前だけ）、本番の枝が `production` で Git の接続が無いときだけ進む。終わりに（失敗しても）本番の設定の指紋（本番の設定・本番の配備の ID・枝・ドメイン）と本番の URL の応答（ヘッダーと本文の sha256）を前と比べ、違えば失敗にする。本番の Pages の配備と同じ concurrency の列に入るので、その間に本番のリリースは入らない。
- Function（#1017 のレビューの残り）: 配る channel が開いているとき、P の要求で予期しない throw は 503（`no-store`）。P の外だけ静的なファイルへ。指し先の 404 は本文が `no_pointer` のときだけ「指し先なし」、ほかの 404 は読み失敗。preview だけの設定 `PP_PREVIEW=1` で全ての答えに `x-robots-tag: noindex`、R2 から配った P には目録のキー `x-pp-manifest-key`。preview の `robots.txt` は全部 Disallow。
- CI（`tests`）に本番 Worker の `wrangler deploy --dry-run`（`PublisherPointer` があり、Function のコードが無いこと）。`pointer_read` のテストに DO の alarm が動かないことを足した。
- この PR では配備も dispatch もしていない。本番の Pages・公開データ・公開の基準は変わらない。

### Added — 段階 3 PR8f-1: Pages Function が読む指し先の読み口と、channel を設定で選ぶ形（Fixes #1012、design 57 D-57-30）

- 本番 Worker に名前つき entrypoint `PublisherPointer` を足した。service binding からだけ呼べ（インターネットの URL は無い）、`PUBLISHER_ENABLED=1` の間だけ `GET /pointer?channel=shadow` に `{version_id, manifest_key}` だけを返す（ほかの channel は 400、指し先なしは 404、DO の誤りは 503、どれも `no-store`）。Publisher DO には読むだけの内部の op `pointer_read` を足した。
- Pages Function の channel をコードの固定から設定 `PP_THEME_FUNCTION` に変えた。`shadow` だけが R2 から配り、`prod`（段階 4 まで閉じたまま）・空・ほかの値は素通し。入口のどこで throw しても静的なファイルに落ちる。preview 用の Pages の設定が本番の deploy の作業ディレクトリに入らないことをテストで固定した。
- 配備はしていない（preview は PR8f-2）。本番の Pages に Function は入らず、公開データ・公開の経路・公開の基準は変わらない。
### Added — Container の起動時の int8 の計算方式の確かめと、ずれる側の版の拒否（Refs #947 #905 #902、design 57 D-57-28）

- pipeline の Container の wrapper が、起動の最初に自分の CPU の int8 の計算方式（`x64-vnni`・`x64-maddubs`・`unknown`）を `localKernel()` で確かめ、子のプロセスを作る前に pipeline の Durable Object に報告する。記録はゲートの段より前の 1 回だけで、ゲートが動かす T のコードは後から足すことも変えることもできない。
- テーマを作る run（埋め込みを Container で計算する）は、`x64-vnni` 以外（分からないときも）では版を作らず、理由（`int8_kernel_not_vnni`・`int8_kernel_unknown`・`int8_kernel_unrecorded`）を `/status` に出す。版の目録に `int8_kernel` を記録する。取り込み（ingest）と P の再生（replay）は埋め込みを計算しないので止めない。
- Publisher: `shadow-build` は `x64-vnni` でない（#947 より前の目録も）テーマの版を、列にも GitHub にも書く前に断る。DO の目録の確かめは、prod の publish・rebuild の版に `x64-vnni` を求め（欄の無い古い目録も断る）、影の古い目録は今までどおり読める。スイッチ・公開データ・公開の基準は変えていない。
- 上の「版を作らない」に当たる機械のテーマの run（`gate` つき。組の候補の形も）は、計算方式の報告の直後に終わる（終了コード 9。復元・生成・T の取得・ゲート・上流の API への要求は 0）。ローカルの実行と、取り込み・再生・確かめ直しの run は止めない。版を断る条件は変えない（Refs #1015）

### Added — 段階 3: 影のロールバックの仕事と、自動修復・毎日の検査の練習（Refs #999 #875、design 57 D-57-25〜27）

- 運用者の仕事 `POST /api/publisher-jobs/rollback-run`（`PUBLISHER_TOKEN`、`PUBLISHER_ENABLED=1` の間だけ）: 影のチャネルの待っているロールバックを、develop の先端 T の ingest の形の判定で最後まで進める。悪い影の版が変えたパスで T が戻し先と同じなら、T の木を `cf/shadow` に commit して切り替え、取り込みの止め（`*` の hold）を外す。それ以外は止まった（stuck）・保留（held）・変更なし（unchanged）のどれかで必ず終わり、記録が「進行中」のまま残らない。prod のチャネルは断る。
- theme build の影に影だけの練習の印 `drill: "skip_flip"`: commit の後で切り替えをわざと飛ばし（知らせ `drill_skip_flip`）、5〜10 分で自動修復が切り替えることを確かめられる。ほかの仕事・公開の op では断る。
- runbook に A3・A4・A5 の練習の手順（A4 はオーナーの手元で `cf/shadow` に `apps/**` を触る App の commit を作り、翌朝の検査で見つけて閉じる）。本番の公開の経路・公開データ・公開の基準は変えていない。

### Fixed — 再生の run を theme build と見分ける印（#992、PR #994 のレビュー、design 57 D-57-24）

- 再生（`gate.mode: "replay"`）の run の release は kind `publish` で theme build と同じ形だったので、`shadow-build` が再生の release を `cf/shadow` に commit する、`replay-verdict` が T = P^ の theme build や別の P′ の再生を P の再生として記録する（以後 `already_applied` のまま）という取り違えがあった。run の記録の `promoted`・`promoted_tree` を、再生の run の目録（`replay`）と `gate.json` の R2 customMetadata に付け、`shadow-build` は印のある release を 409 `replay_release` で断り（GitHub にも DO にも書かない）、`replay-verdict` は印が P と P の tree に一致する run だけを受ける（違えば `not_a_replay`、何も記録しない）。
- `classifyReplayDiff`・`promoteSlugs` は元の mode も比べる（100755→100644 の変更は promote ではない）。state の `replay` に `gaps`（使える判定が無く断った回数）を足し、行の上限で外れた P を数え直さない接頭辞の集合を持つ。スモークは P の木と門を通した木で違う配るパスを出す。runbook に theme-on-demand の知らせが取り込みの影と同じ 300 行の上限を共有することを書いた。公開データ・本番の経路は変わらない。

### Changed — 段階 4 の前: 本番用の releases バケットと prod の T の鮮度（Fixes #963）

- 本番の Worker に非公開の R2 バケット `paperpilot-releases-prod`（binding `PROD_RELEASES_BUCKET`）を足した。pipeline の Worker には入れない（テストで固定）。Publisher DO は prod の版の目録をこのバケットからだけ読み、影は今までどおり `paperpilot-pipeline-shadow`。段階 3 は prod のチャネルを開けていないので、今日の動きは変わらない。
- prod の版は、T が指し先の版の `base_tip` の子孫で develop の先端から 50 commit・2 時間以内のときだけ作れる（design 57 D-57-23）。仕事が GitHub で確かめた証（`prod_freshness`）を内部の op で渡し、DO が登録・commit・flip・修復で確かめる。影は変えていない。

### Changed — 段階 4 の前: Container の仕事の印と、証を Worker の中だけにした（Refs #986）

- Publisher DO は Container の仕事かどうかを、enqueue の時に DO が付ける印（`container`。`true` は内部の op `enqueue_container` だけ）で決める。request id や `manifest_key` の見分け方は #986 より前の行だけに使う。公開の `enqueue` は Container の仕事に見える item を 400 で断る。
- `cursor_from`・`aggregates_unverified` は Worker の仕事が計算して内部の op `register_version_internal` で渡す。公開の `register_version`・`done` はこの欄を 400 `internal_proof_field` で断り、Container の仕事の登録を 409 で断る。
- 登録の `cursor_moved` をやり直せる扱いにした。取り残しの鎖の途中の、ref で見つかった `abandoned` の ingest の版も片付けの対象にした。
- 影だけの変更で、公開の基準・配るファイル・本番の経路は変えていない。

### Changed — 1 論文ビュー（Focus View）の関係の呼び名を他の画面にそろえた（Refs #521 U14）

- `/lineage/`（Focus View）の関係タイプと線・関係一覧の名前を、学会・テーマの家系図と同じ表にそろえた（baseline_only は「参照（背景）」、contrasts は「対立」）。判定の意味・データ・公開基準は変えていない。Focus View の表が共有の表と同じであることを試験で固定した。

### Added — 段階 3 PR8e-3c-2: 取り込みの判定を Worker が読み直して記録する運用者の route（Refs #968 #875）

- `apps/api/src/publisher/ingest-verdict.ts`・`ingest-verdict-state.ts`・`routes/publisher-jobs.ts`: `POST /api/publisher-jobs/ingest-verdict`（`PUBLISHER_ENABLED` がちょうど `1`、Bearer = `PUBLISHER_TOKEN`。off なら 404）。終わった pipeline の ingest の run の目録と `gate.json` を影のバケットから読み直し、`gate.json` の cursor = base = Publisher DO に保存した cursor（完全一致、`cursor` = T は DO の cursor が T のときだけ）、compare `cursor...T` と `T...develop` が `ahead`・`identical`、T の P = 目録の P（集計 3 つ以外は T の blob）、`removed` = GitHub の P(cursor) − P(T) を確かめる。`cf/shadow` と差があれば `commitVersionToShadow`（kind `ingest`）、DO の内部の操作 `record_ingest_verdict` が 1 つの取引で cursor を照らし直して切り替え（または `done(unchanged)`）、cursor を T に進め、取り込みの影の行に `container_verdict` を書く（書き手の申告は `runner_report` に残す）。同じ run の 2 回目は `already_applied`。
- `removed_by` は GitHub から取り直す（20 件まで）か「不明」（`removed_by_known: false`、`app: null`）。Container の鎖の `removed_by[].app` も false でなく null（D-57-15 の行を直した）。
- `commit-client.ts`: ingest に限り T の木をそのまま commit できる（変更 0 件、`/git/trees` を呼ばない）。`container_verdict_unprotected` の歯止めは変えていない。
- runbook の手順 2 に「T が develop 上か」、手順 5 に route の呼び方。`container-image.yml` の ingest の smoke が cursor..T の変わったパスを出す。drift set を更新。

### Added — 段階 3 PR8e-3c-1: Container の ingest の形のゲート（Refs #968 #875）

- `apps/api/src/pipeline/container-env.ts`・`container-run.ts`・`run-result.ts`・`run-release.ts`: pipeline の開始の本文の `gate` に ingest の形 `{mode: "ingest", tip, tree, cursor, cursor_tree}`（CLI の引数・`features` は持てない、egress は codeload だけ）。要約の `gate_verdict.mode` に `ingest`、版の `kind: ingest`、開始と形が違う判定は版を書かない（`mode_mismatch`）。`PIPELINE_ENABLED` の後ろだけ（今は 404）。
- `apps/pipeline/src/lineage/theme/containerGate.ts`・`containerGateEnv.ts`・`containerRunCli.ts`: ingest の run は theme の CLI を流さず、cursor と T の tarball を取り、両方の木を照らし、木だけの鎖（cursor → T）で `release/gate --mode ingest`（base = cursor）を流す。判定は本物の commit で報告し、`removed_by` は空（D-57-18）。
- gateParity に「鎖の判定 = 本物の履歴の判定」の組、`container-image.yml` に ingest の smoke。design 57 に D-57-18・D-57-19（起動は運用者の呼び出し）、runbook に手順。
- Worker の側（取り込みの影の行への記録と `cf/shadow` への commit）は PR8e-3c-2。

### Changed — 段階 3: 取り込みの影の残り 1〜5（Refs #966 #964 #965。項目 6 は未着手）

- `rollbackCancel.ts`: `regen-themes`・`theme-feeds`・`collect-weekly` の `ingest-shadow` ジョブを「どの状態でもよい横のジョブ」（`sideJobs`）として扱う。実行中でも待ちの公開を取り消せる。
- `ingest-shadow.ts`: `ingest_shadow_mismatch` を (source, reason) ごとに 1 件にまとめ、一致した行が来るまで増やさない。`rebuild_match === false` なら `match` が null でも知らせる。source ごとに 1 時間 20 件を超えると 429（`ingest_shadow_rate_limited`）。`ingestShadowSummary` に `unmeasured`・`unmeasured_streak`・`last_error` を出し、3 回続けて測れなければ `ingest_shadow_unmeasured` を 1 回知らせる。
- 3 つの workflow の `ingest-shadow` ジョブの `setup-pnpm` に `timeout-minutes: 8`。
- テスト: CLI の `servedBlobs` と Worker の `servedBlobsAt` を同じ git の木で比べる。

### Added — 段階 3 PR8e-3b: 取り込み端点と GitHub の取り込みの影、一致の割合（Refs #964 #875、#963 の 1・2・5〜8）

- `apps/api/src/routes/publisher-jobs.ts`・`publisher/ingest-shadow.ts`: `POST /api/publisher-jobs/ingest`（`PUBLISHER_ENABLED` が `1` のときだけ。今は 404）。D-56-16 の取り込みトークン（`PUBLISHER_INGEST_TOKEN`、入れ替えの間は `PUBLISHER_INGEST_TOKEN_PREVIOUS` も。両方を毎回一定時間で比べる。`PUBLISHER_TOKEN` と同じ値は 503）。Worker は App の読み取りの token で commit が develop から辿れることと配るファイルの blob の要約を自分で読み、Publisher DO に 1 行（`ishadow:*`、上限 300）と累計（`istats:*`）を記録する。`/api/publisher/state` の `ingest_shadow` に一致の割合。列にも GitHub にも書かない。
- `regen-themes`・`theme-feeds`・`collect-weekly`: 別の job `ingest-shadow`（変数 `PAPERPILOT_INGEST_SHADOW` がちょうど `on` のときだけ。既定は off、`continue-on-error`、`contents: read`、token は env だけ）が `apps/pipeline/src/release/ingestShadowCli.ts` で通知を送る。公開の job は変わらず、この job を待たない。
- #963: `register_version` が Container の判定の仕事を影以外のチャネルで断る（段階 4 の仕掛け線）、(b′) の書き方、同じ run ID で slot・目録が違う item は release を読み直す、影の仕事の答えに `request_id`、`MAX_FILES` を 256 に下げ `release_too_large`、runbook（長い `--max-time`、`cf/shadow` は GitHub 上で読める）。

### Added — 段階 3 PR8e-3a: theme-build の影の配線（Container の版 → Publisher DO → cf/shadow）（Refs #961 #875、Fixes #960）

- `apps/api/src/publisher/shadow-build.ts`・`routes/publisher-jobs.ts`: `POST /api/publisher-jobs/shadow-build`（`PUBLISHER_ENABLED` が `1`、Bearer の後だけ。今は 404）で、Container のゲートが `pass` で影のバケットに書いた版を照らし直し（目録・`gate.json`・object）、T が develop から辿れることを確かめ、変わったファイルだけを `cf/shadow` に commit して影のチャネルで切り替える。develop と本番には触れない。
- Publisher DO の目録の読み手を R2 の binding `RELEASES_BUCKET`（影のバケット）から作る。`wrangler.jsonc` に `vars` の `GITHUB_APP_ID`・`GITHUB_APP_INSTALLATION_ID` と R2 の binding を足した。
- #952 のレビューの 4: App の JWT の時刻は token を作るその場で読む。乗せ直しを含む試しの前ごとに lease を延ばし、乗せ直しの前にゆらぎつきの待ち。
- #960: `anchor_reset` の知らせのキーに時刻を入れる、片方の枝だけ止まっているときにもう片方を動かす再開を断る、止まっているかは最新の検査の `walk_incomplete` で決める。

### Added — 段階 3 PR8e-2: Publisher の毎日の検査の前回の先端と知らせ、removed_by の App の印（Refs #958 #875）

- `apps/api/src/publisher/daily-state.ts`・`daily-run.ts`: 毎日の検査の前回の先端（develop・`cf/shadow`）と開いている知らせを Publisher DO に保存し、Worker の毎日の Cron が `PUBLISHER_ENABLED` が `1` のときだけ `contents: read` の token で検査を回す。知らせは watchdog の `alert.yml` の issue に載り、オペレーターが `ack_daily_findings` で閉じるまで残る。今は `PUBLISHER_ENABLED` が無いので動かない。
- #959 の Opus レビューの直し: (M1) 毎日の検査が 400 件超の知らせ・1000 文字超のパスで run ごと拒まれて先端が止まる問題を直した（長いパスは 900 文字 + hash に切る、200 件超は `findings_truncated`、形が合わない知らせは捨てて `findings_invalid`。run は拒まない）。(S1) `ack_daily_findings` は `reason` 必須・`alerts` に記録・`findings_acked` の知らせを 1 つ残す。先端が止まったときの `reset_daily_anchor`（Bearer、`reason` 必須、記録つき）を足した。(S3) `removed_by.app` は何の判断にも使わない旨のコメント。`findings_dropped` の件数の計算を直した。
- #959 の Opus 再レビューの直し: (M2) `reset_daily_anchor` は止まった先端（開いている `walk_incomplete` か失敗の連続）のときだけ通し、`anchor_reset` の知らせを残して、毎日の検査が 1 回報告するまで閉じられないようにした。(L1) 200 件で切るとき ref 全体の知らせを必ず残す。(L2) `findings_truncated` に歩いた範囲。(L3) `clipPath` がサロゲートペアを割らない。(L4) shadow を null に戻す reset は拒む。
- ゲートの `removed_by` の各項目に `app`（消した commit か入れた commit が Publisher の App の bot）を足した（D-57-15）。App の名前は `@paperpilot/core/publisher-app` の 1 つの定数。
- #952 のレビューの low の直し: `commitVersionToShadow` は判定の `tip` が `base_tip` と違えば何も書かずに拒む、目録の書き込みの失敗・ref の答えの読めない失敗は版を取りやめて再試行できる止まり方、`prepare_commit` の拒みは lease・状態の符号だけ再試行、ref に無いと分かった取りやめた版の commit は `claim` で渡し直さない。

### Added — 段階 3 PR8e-1: GitHub App の設定と cf/shadow への commit の手順（Refs #951 #875）

- `apps/api/src/publisher/app-config.ts`: Worker の secret `GITHUB_APP_PRIVATE_KEY`（PKCS#8 だけ。GitHub の PKCS#1 は `openssl pkcs8 -topk8 -nocrypt` で直す案内つきで拒む）と `GITHUB_APP_ID`・`GITHUB_APP_INSTALLATION_ID` を、`PUBLISHER_ENABLED` が `1` のときだけ読む。仕事ごとに `contents: write`（`cf/shadow` への commit）か `contents: read`（毎日の検査）だけの token を、このリポジトリだけに絞って作る。
- `apps/api/src/publisher/shadow-commit.ts`: Publisher DO の台帳を通して 1 つの版を `cf/shadow` に commit する（台帳 → 目録 → ref、`force: false`）。`cf/shadow` が動いたら同じ木を新しい版 ID で乗せ直す（最大 5 回）。develop は書かない。どこにも配線していない（本番の動きは変わらない）。

### Fixed — 生成は CPU の計算法がずれない側の runner だけで行う（Refs #905）

- `theme-on-demand`・`regen-themes`・`theme-feeds` は、生成の前に runner の CPU の flags で int8 の計算法を確かめ、`x64-vnni`（公開データ・Container と同じ側）でなければ止める。同じ run の `cpu-retry` が同じ入力で workflow を dispatch し直す（最大 4 回、`cpu_attempt`）。モデル・公開データ・判定の規則は変えない。
- 見張りは、追従の run がずれる側で止まっただけのときは報告しない（`CPU_DRIFT_SIGNATURE`）。repo variable `CPU_GATE_MODE=off` で報告だけにできる。

### Changed — 画面の呼び名をそろえた（Refs #521 U14）

- ablation は「成分分析」、「エッジ」は「線」、テーマ依頼フォームの「生成する」は「依頼する」にした。

### Fixed — PAT が拒まれた回のあとに同じ本番の遅れを出し直さない（Refs #937）

- 見張りで GitHub が認証を拒み、本番の版を確かめられなかった回も、開いている遅れの知らせを引き継ぐ。回復した回に同じ遅れが新しい問題（🆕）にならない。

### Fixed — 本番の遅れの見張りの引き継ぎと部分比較を直した（Refs #932）

- 読み取り失敗が続いても、開いている遅れの知らせを残す（回復した回に新しい問題として出さない）。引き継いだ知らせの文はキーの種類ごとに分けた。
- ロールバック後の部分比較で、見えるいちばん古い commit の変更も数える。日時が壊れた commit は「確かめられなかった」にする。

### Changed — pipeline の Container image を Node 24 に（Refs #812）

- `docker/pipeline/Dockerfile` の base image を `node:22-bookworm-slim` から `node:24-bookworm-slim`（digest 固定、multi-arch index）に上げた。Node 22 は 2027-04-30 で終了する。版の検査（`r758-container-image.test.ts`）は Node 24 の bookworm-slim を要求する。配備はまだで、次の `pipeline-deploy` で反映される。

### Changed — 本番の遅れの見張りの知らせ方を直した（Refs #930）

- 「確かめられなかった」は 2 回の見張りで続いたときだけ知らせる。1 回の読み取り失敗では Issue を開きも閉じもしない。
- 検査が例外を投げても、他の検査の結果は残る。
- ロールバックから 24 時間を過ぎ、その後の配るファイルの変更が本番に無ければ【低優先】で知らせる。
- 遅れの知らせに「記録の手順の失敗」の可能性を足した。

### Changed — 本番が develop の配るファイルの変更に遅れたら watchdog が知らせる（Refs #925）

- Worker の watchdog に `checkProductionLag` を追加。本番の配備の記録の最新の成功の版が、develop に 60 分より前に入った配るパス（`pages-release.yml` の `ADMIT_PATHS` と同じ一覧・同じ一致の規則）の変更を含まないと知らせる。60 分前の develop の先端は first-parent でたどって決める
- 最新の記録がロールバックなら知らせない。読めない・判断できないときは【低優先】の「確かめられなかった」を 1 つ（同じキーで重複しない）。GitHub の呼び出しは 1 回で最大 6 回、URL はこのリポジトリの API だけ
- テスト: `apps/api/test/watchdog/production-lag.test.ts`（偽の GitHub API）、`i925-production-lag.test.ts`（パスの一覧・ロールバックの印・記録の作り手の一致）。公開の基準・公開データは変わらない

### Changed — ロールバックの手順と、取り消し失敗の表示（Refs #791 #926）

- runbook に「運用: Pages のロールバック」を追加（次の release までしか効かない・先に develop を revert か凍結・後で `pages.yml` を実行・読むだけの試し・訓練の確認表）
- `pages-rollback.yml` の `cancel_pending` が失敗したら run の要約にも書く
- テスト: どの workflow も `checks: write` を与えない（watchdog が取り消しの注記を信じる前提）

### Changed — ロールバックの前に待ちの pages-release を取り消す・取り消しを watchdog が失敗と数えない（Refs #791）

- `pages-rollback.yml` は concurrency を持たず、本番を変える `rollback`・`smoke`・`record` は新しい呼ばれる側 `pages-rollback-apply.yml`（`paperpilot-pages-production`・FIFO）で 1 つの枠として動く。新しいジョブ `cancel_pending`（`actions: write` だけ、best-effort）が、列で待っている `pages`・`collect-weekly`・`conference-on-demand`・`regen-themes`・`conference-lineage-regen`・`theme-feeds` の run（release のジョブがすべて未開始のものだけ）を取り消す。theme-on-demand と始まった release は取り消さない
- Worker の watchdog は、ロールバックが取り消したと注記に記録した run の `cancelled` を失敗として知らせない（取り消しの前に失敗した job があれば知らせる）
- テスト: `rollbackCancel.test.ts`（偽の GitHub API: theme-on-demand・進行中・他の workflow・ページ送り）、`i791-rollback-cancel.test.ts`（workflow の形・権限・許可リストと workflow の一致・watchdog と定数の一致・regen-retry）、`apps/api/test/watchdog/rollback-cancel.test.ts`。公開の基準・公開データは変わらない

### Changed — 重ねた取得・復元の止めるスイッチ・やり直し表示・低優先度（Refs #921 #918）

- start body の `gate` に `overlap: false` を付けると、T の取得・復元を CLI の後で順番に実行する（比較用の実行・止める手段）。省略時は重ねて実行。DO はラッパーにだけ `PAPERPILOT_RUN_GATE_OVERLAP=off` を渡す（未設定・`on` 以外は順番の実行）
- 要約の `gate_verdict` に `overlap`（重ねたか）・`retried`（重ねた取得・復元が失敗して CLI の後でやり直したか）・`wait_ms`（CLI の後で待った時間）を追加。Worker の検査は 3 つ全部か全部なし（古いラッパー）で、型と組み合わせも確かめる。最大でも 1 KiB 未満
- 重ねた取得・復元は CLI の起動から 10 秒後に始め、tar・git は `nice -n 10` で動かす（CLI のモデル読み込みと CPU を取り合わない）。ゲートが待ち始めたら（CLI が終わったら）残りの待ちは飛ばす。順番の実行とやり直しは今まで通り
- テスト: `containerGateFollowups921.test.ts`（スイッチ、要約の 3 項目、tar・`git add` の途中で中止すると子が止まり結果が確定し作業ディレクトリが消える、遅延と中止、nice の値）と `gateOverlap921.test.ts`（start body の検査、env 名の一致、要約の検査、1 KiB）。通常の出力・公開データは変わらない

### Added — 話題の門の境目に近い判定を stderr に出す（Refs #810）

- 埋め込みの z がしきい値から ±0.05 以内の判定を 1 件 1 行で stderr に出す（`topic-near-threshold: gate=… id=… z=… threshold=… verdict=admit|reject`、`weak-entry` は末尾に `check=exempt|checked`、題名は出さない）。build の最後に `topic-near-threshold: n=<件数>`（#923）。`lineage.json`・meta などの出力ファイルは変わらない

### Changed — Container ゲートの取得・復元を CLI と重ねて実行する（Refs #918）

- ゲートのある Container の run で、T の tarball の取得と復元をテーマ CLI と同時に始め、CLI の後のゲートはその終わりを待つだけにした。判定・木の検査・egress の鍵（取得と復元の後、runGate の前）の順番は変わらない。CLI が lineage を書かなければ取得と復元を止める（`no_output`）。重ねた取得・復元が失敗（`fetch_failed`・`timed_out`）したら CLI の後に 1 回だけやり直す
- 復元の repo は圧縮なしの loose object（`core.looseCompression 0`、`gc.auto 0`）。object の ID は変わらない。Mac で復元 5.9 秒 → 4.1 秒。復元の tar・git は非同期
- 要約の `gate_verdict.ms` は CLI の後にゲートがかけた時間になった（`fetch_ms`・`restore_ms`・`gate_ms` は各段の実時間のまま）。実測の数字からは、ゲートのある run が 1 回あたり約 45〜55 秒短くなる見込み（配備後に 1 回の run で確かめる）
- テスト: `containerGateOverlap918.test.ts`（重ねた判定が順番の判定とバイト一致、鍵は取得と復元の後でゲートの前、失敗・タイムアウトのやり直しは 1 回、木の不一致はやり直さない、CLI が書かなければ取得を止める、ラッパーの開始は reject しない）。通常の出力・公開データは変わらない

### Fixed — regen-themes の人が通す入口を #618 の関門だけに狭める（Fixes #916）

- `regen-themes` の入力を `allow_left_out` にし、書いたテーマに新しい CLI フラグ `--allow-left-out` を渡す。外すのは OpenAlex が外した公開論文の関門（#618）だけで、展開の失敗による縮小の関門は残す。前は `--allow-incomplete` を渡していたので、人が確かめて回した再実行がたまたま一時的な取得失敗で公開ノード・辺を失っても公開されえた。前の名前 `allow_incomplete` は同じ意味の別名（非推奨の警告つき）。CLI の `--allow-incomplete`（両方を外す）は手元での手動利用のために残す
- 要約の「Rebuilt with --allow-left-out」は実際に作り直せた（rc=0）テーマだけに出す。publish guard の拒否（`refused:`）の理由も 1 行にまとめ、理由は 400 文字（コードポイント）で切る（マルチバイト文字の途中で切らない）
- snapshot の manifest に記録する正規化済みの引数（`normalizeThemeArgv`）には、`--allow-left-out` を付けたときだけ `allowLeftOut: true` を入れる（#849 の `now` と同じ）。常に `allowLeftOut: false` を入れていたので、#916 より前に R2 へ撮った snapshot の再生がすべて「argv differs」（exit 2）で拒まれていた（レビューで判明）
- `regen-themes`: `allow_left_out` に書いたテーマが別の関門（展開の関門など）で止まったら `::error::` と要約の「Listed in allow_left_out but refused」の行で示す。両方の入力に同じテーマがあれば 1 回に数える。非推奨の警告は `allow_incomplete` が実際にテーマを書いたときだけ。README の CLI のフラグに `--allow-left-out` を足す
- テスト: `allowLeftOut916.test.ts`（フラグの解釈と build までの受け渡し、`--allow-left-out` でも展開の関門は止める、`--allow-incomplete` は両方外す）、`i914-regen-left-out.test.ts`（偽の CLI で `--allow-left-out` だけが渡る、別名、展開の関門で止まったテーマは「Rebuilt with」に出ず「Listed in allow_left_out but refused」に出る、重複の除去、非推奨の警告の条件、1 行化と UTF-8 での切り方）、`allowLeftOutArgv916.test.ts`（フラグなしなら manifest の引数に `allowLeftOut` が無い、#916 より前の R2 の snapshot の manifest の引数とバイト一致）。通常の出力・公開データは変わらない

### Changed — #618 の続き: 止まったテーマの見える化・人が通す入口・テスト（Refs #914）

- `regen-themes` は exit 4 のテーマを結果 JSON の理由つきで要約に出し、OpenAlex が外した公開論文による拒否（#618）は `::error::` にして `verdict` を失敗にする（統合待ちで止まったテーマが埋もれない）
- `regen-themes` に `allow_incomplete` 入力（テーマ名か slug の一覧、既定は空）。書いたテーマだけに `--allow-incomplete` を渡す。手順は runbook
- 拒否の理由に、人が確かめる公開ノードの ID と題名（最大 3 本）を足す。キャッシュに当たったときの関係キャッシュの読み込みを 1 回に
- 既知の 2 件（graph-neural-network の GNN サーベイ、low-rank-adaptation の AdaMix）は識別子が一致する根拠が無いので一致扱いにせず、人が確かめる exit 4 として設計 41 に記録
- 足りなかったテスト（`--allow-incomplete`、R2-76 の除外、arXiv だけの統合、題名が違うものは除外しない、S2 で取り戻したときと cross-node の転送、一時的な失敗でキャッシュしない）。通常の出力・公開データは変わらない

### Fixed — OpenAlex の一括取得で抜けた ID を記録し、公開ノードが黙って消える作り直しを止める（Fixes #618）

- `filter=openalex:W1|W2…` の一括取得は 200 のまま、一覧の既定の表示が外す work（統合された ID・expansion work・2026-11-19 からの pulled work）を返さない。前はこれを「そんな論文は無い」と同じに扱い、失敗として数えず、関係キャッシュにも完全として書き、完全性の関門（exit 4）も公開版と照らさなかった。公開済みのノードがこの形で消えても、そのまま公開されえた
- 抜けた ID を `fetchRelated` が受け取り、関係キャッシュの項目に `left_out` として残し（抜けが無い項目のバイトは今までどおり）、取り直しのときもキャッシュから読んだときも完全性の台帳（`BuildCompleteness.leftOutIds`）に渡す。テーマの作り直しは新しい関門 `leftOutGateBlocks` で、抜けた ID の公開済みノード `openalex:<ID>`（またはそれに付いた公開済みの辺）が新しい結果に無ければ exit 4 で止める（DOI/arXiv が同じ別 ID のノードがある統合らしいもの、R2-76 の意図した除外は数えない。`--allow-incomplete` で通せる）
- 返す論文・`meta.completeness`・抜けの無い作り直しの出力は変わらない。flash-attention の snapshot（抜け 6 回を含む）のオフライン再生で `lineage.json` が capture とバイト一致。直す前に落ちるテスト 7 件（`openalexMissingIds618.test.ts`）。公開データは変わらない

### Fixed — 段階 2: 起動中かもしれない Container を stop しても上限を保つ・409 `booting`・runId の使い切り（Refs #901, #906）

- #904 の再レビューの追従。stop のとき記録が開いていて動いた証拠（`runningSeenAt`・要約）が無い（起動中かもしれない）と、前は `destroy()` を呼ばずに alarm を消していた（起動 200 s・121 s で 202・stop の模型で、後から起きた Container に上限が無い）。今は `destroy()` を必ず呼び、記録を `stopped` で締めて `stoppedUnconfirmedAt` を残し、alarm は消さずに min(上限, 今 + 30 s) にかけ直す。alarm は上限まで 30 s ごとに見て、起きてきた Container を destroy する。その記録の上で `container.start()` が投げた戻しも alarm を消さない
- 起動猶予（360 s）による start の拒否を 409 `starting` から 409 `booting` + `retryAfter`（秒、`Retry-After` ヘッダも）に分ける。猶予を過ぎても、証拠が無く上限前の開いた記録があれば 409 `stop_required`（新しい start が起動中の Container の intercept を付け替えない）。オペレーターが stop すれば start できる
- intercept の登録に入った試行は runId を使い切る（DO の storage に tombstone）。`intercept_failed`・`start_failed` の後に同じ runId で仕様を変えたやり直しは 409 `run_id_used`。打ち切った登録の遅れた intercept がやり直しに結び付かない
- 直す前に落ちるテスト 8 件（`bootGrace906.test.ts`）。公開データ・本番の Worker（`paperpilot-themes`）は変わらない。pipeline の Worker には次の `pipeline-deploy.yml` で入る
- #907 の再レビュー（M1）: そうして止めた run を**もう一度** stop すると、記録は閉じているので通常の道に入り、30 s ごとの見張りの alarm を消していた（起動 200 s・202・stop・stop・起動が終わる → `running: true` で alarm 無し）。今は 2 回目以降の stop も destroy をもう一度試し（失敗しても続ける）、記録はそのまま、alarm を min(上限, 今 + 30 s) にかけ直す（何度でも同じ）
- 止めた run の起動猶予（start から 360 s）の中の start も 409 `booting` + `retryAfter` で断る（起動中の Container を新しい run に付け替えない）。start の途中に鳴った alarm のかけ直しも、記録が開いているか見張り中なら、その run の上限より後にしない
- runId の tombstone は値を使った時刻にし、書くたびに古いもの（上限 + 猶予 + 30 分より前）と新しい順で 200 個を超えた分を消す（消せなくても start は止めない）
- alarm を消す・書き換える道（stop・alarm・要約の後・/status の照合・start の戻し・終了の記録）を「Container が起動中か動いている間は、その run の上限以下の alarm がある」で見直し、start・stop・alarm・status・要約・起動の完了・終了・DO の作り直しのでたらめな並び 160 通りでそれを確かめるテスト（`bootWatch907.test.ts`、直す前は 2 回目の stop の並びで落ちる）

### Fixed — 段階 2: deploy 直後の最初の start が blockConcurrencyWhile の 30 s を超えて 503 になる（Fixes #901）

- pipeline の Durable Object の start を `blockConcurrencyWhile` の外で走らせる。前は start 全体（runId の R2 確認・intercept の登録・記録・alarm・`container.start()`・`setInactivityTimeout`）をその中で回していて、deploy 直後は `container.start()` の後の `setInactivityTimeout` が新しい image の初めての起動を待って 30 s を超え、DO が reset されて Container が起きず、記録だけが開いたまま 503 になった
- 並びは今までどおり `StartGate` で守る（start の途中の 2 つ目の start・stop・alarm は断り、`/status` は記録を締めない）。intercept の登録と `setInactivityTimeout` は 120 s で打ち切る（intercept は何も書かずに 503 `intercept_failed`、`setInactivityTimeout` はログに残して 202）。start のログに段ごとの時間
- レビュー（#904）の指摘: start が 120 s で 202 を返した後もまだ起動中（`running: false`）の Container があると、やり直しの start が記録を上書きし、`container.start()` が投げた戻しで上限の alarm を消して前の run を `unknown` で締めていた（起動が 200 s かかる模型で、Container が上限なしで残る）。記録が開いていて、動いた証拠（`runningSeenAt`・要約）が無く、始めて 360 s（`PIPELINE_START_STEP_TIMEOUT_MS` の 3 倍）以内なら、新しい start は 409 `starting`。`container.start()` が投げたときに前の run が開いていれば、締めずにそのまま戻し、alarm を min(前の startedAt + 90 分, 今 + 30 s) にかけ直す
- 同じく軽い指摘: 打ち切った intercept の登録は、遅れて返った呼び出しの後に続きを登録しない（AbortSignal を呼び出しごとに確かめる）。runId の R2 の list と snapshot の head も 120 s で打ち切る（503）。start の途中に来た alarm は投げずに 30 s 後にかけ直す
- 直す前に落ちるテスト（30 s の上限を持つ `blockConcurrencyWhile` と、45 s かかる初めての起動の模型）。公開データ・本番の Worker（`paperpilot-themes`）は変わらない。pipeline の Worker には次の `pipeline-deploy.yml` で入る

### Fixed — image の埋め込みの検査を CPU の int8 の計算法ごとの参照で比べる（Fixes #902）

- container-image の「Embedding numbers match the runner reference」が AMD EPYC 7763 の runner で 3.7e-3 ずれて落ちていた。原因は q8 モデルの int8 の行列積の計算法: VNNI・AMX のある CPU は正確に足し、無い CPU（AVX2 だけ）は onnxruntime が `VPMADDUBSW` を使って 2 つずつの和を int16 に飽和させる。runner 12 本で、飽和の有無は CPU の flags と 12/12 一致（CPU の名前とは一致しない: AVX-512 を隠した EPYC 9V74 も飽和）、同じ計算法の中は差 0
- 許容は広げない。参照を計算法ごとに 2 組持つ `topicEmbeddingReference-v3.json`（`x64-vnni` = v2 と同じ、`x64-maddubs` = EPYC 7763）にし、検査はその runner の flags で組を選ぶ。参照の無い組・x64 でない CPU は落ちる。もう一方の組との差は報告だけ
- 判定への影響を測った（4,576 本の論文の文、門の形の近似）: 計算法の間で約 1 %（754/73,216、公開ノードだけなら 12/817）の判定が入れ替わる。GitHub の生成は runner の CPU で境目の採否が変わりうるので、#870 のオーナー判断に足した。公開データ・本番は変わらない

### Fixed — Container のゲートの間は egress に鍵をかける（Refs #895 #890）

- ゲート付きの run で、包みが T を取って広げた後・ゲートを回す前に run-result の host へ知らせ、Durable Object が run の記録に `gatePhaseAt` を書く。以後その run の egress は Pacer とすべての API の host（S2・OpenAlex・arXiv・Crossref・DBLP・GitHub REST ほか、codeload も）を 403 `gate_phase_locked` で拒む。run-result の host だけ通る。結びつきの無い intercept・Durable Object に聞けない・別の run は拒む（閉じる側）。鍵が確かめられなければゲートを回さない（`egress_lock_failed`）
- Container の env の名前が全部 `PAPERPILOT_` で始まる契約テスト（spec・feature・secret の全組み合わせ）
- image の CI のゲートの smoke に run と同じ `PAPERPILOT_PACER_RUN_ID`・`PAPERPILOT_EGRESS_PACER_HEADER=1`・`PAPERPILOT_RUN_RESULT_URL` を足し、標準エラーも含めた log に `global pacer` の行が無いことを確かめる
- #894 のレビューの軽い指摘: 埋め込みの trace の `batch_size` が `TOPIC_EMBEDDING_BATCH_SIZE`（1）でなければ拒む。design 56 に評価の埋め込みスコア（`relevance-eval-v1.scores.json`）が 16 本ずつで計算した値であることと、image の検査の 5e-8 を測った CPU（Xeon 8573C・EPYC 9V74・Xeon 8370C）を書いた
- 公開データ・本番の Worker（paperpilot-themes）は変わらない。pipeline の Worker は次の `pipeline-deploy.yml` から

### Fixed — Container のゲートのコマンドに run 用の env を渡さない（Refs #895 #890）

- Container のゲート（`containerGateSpawn`）は、G8 のデータテストを含む各コマンドに wrapper の env をそのまま渡していた。Container の env には run 用の global Pacer の URL と token、キーのプレースホルダ、feature スイッチ、`PAPERPILOT_RUN_*` があり、`citationDetailR274.test.ts` が Pacer に S2 の reserve を出して 5 s のタイムアウトを超え、gate-ss-202612232207 が G8 で fail した（GitHub と image の smoke にはこの env が無いので pass）。ゲートのコマンドの env から `PAPERPILOT_*` をすべて落とす（`gateCommandEnv`）。直す前に落ちるテスト、image の CI smoke も run と同じ形の env（プレースホルダのみ）で回す

### Fixed — 話題の門の埋め込みを 1 本ずつ計算する（#870、オーナー判断 ★A）

- q8 の埋め込みモデルは同じ batch に入る他の文で数値が変わり、cache の状態や GitHub か Container かで境目の論文の採否が揺れていた（#864）。ふだんの生成・評価の道具とも 1 本ずつ計算する（`TOPIC_EMBEDDING_BATCH_SIZE` 16 → 1）。モデルは今の q8（34 MB）のまま
- 埋め込みの cache に名前空間 `b1`（鍵・ファイル名・中身）、Actions cache の鍵も `topic-embedding-vectors-b1-…`。16 本ずつの古い値は読まない。#870 より前の snapshot の凍結ベクトルは使わず、再生がその機械で計算し直す
- image の検査の参照ベクトルを v2（1 本ずつ、runner で計算）にし、v1 を消した
- Mac で監査済み 4 テーマの snapshot `acc3-20261223` を前後で再生: graph-neural-network・vision-transformer は出力が同じ、flash-attention は `meta` の数 1 つ、mixture-of-experts はノード 1・辺 1 が外れる。時間は揺れの中（design 56 §6.2.1）
- 公開データ・監査済みテーマは作り直していない（次の生成から。作り直すときは再監査）

### Fixed — 段階 3: ゲートの `removed_by.commit` の帰属と、監査 fixture の契約テスト（Refs #897 #884）

- ゲートの判定の `removed_by.commit`（判定には使わない記録）を、削除を入れた commit（`landed`）が持ち込んだ範囲だけで探す。消す → 戻す → merge 自身で消す の順のとき、後で戻された古い削除を指していた。直す前に落ちるテスト
- 本物の監査 fixture に `theme:` の重複が無く、全部の監査済みテーマが配られていることの契約テスト（全件のテストで流れる。data-only の promote が流すテストは増えない）
- design 57 に、publish の形のゲートが promote より厳しい意図した差（配っていない監査済みテーマがあると止まる）を書いた。公開の合否の基準と本番は変わらない

### Fixed — 段階 3 PR8d の follow-up: 影の版の書き込みの競合、目録の意味の固定、import の隔離、PID 1 のゾンビ（Refs #892 #890）

- 影の版の object を記録するとき、`git_blob`（WebCrypto の SHA-1）を run の記録を読む前に計算する。読みと書きの間にストレージでない await があると、Durable Object の input gate が開き、同じ run の別の object のアップロードが同じ記録を読んで、後の書き込みが先の行を消しうる（目録が `objects_missing` で書けない）。直す前に落ちるテスト
- 影の目録は Publisher DO に登録しない観察で、`data_commit`（= T）は配るバイトの commit ではない（バイトは T に候補を足した判定の木、結びつきは `files_sha256` と判定の `tree`）ことをコメントとテストで固定。pipeline の Worker の binding は自分の DO・Pacer・影のバケットだけ
- import の隔離のテストを `apps/api/src/pipeline/**` から推移的に辿る形にした（Publisher・GitHub・指し先のモジュールに届かない、ref の書き込みの文字が無い、外の package は Workers の runtime と core の served-paths・site だけ）
- image に `tini` を入れ、entrypoint が PID 1 のときに exec する。孤児になった孫（プロセスグループで殺したゲートのコマンド、二重 fork）が回収され、ゾンビに残らない。image の CI で PID 1 が tini でゾンビが 0 なことを確かめる
- 本番は変わらない（pipeline の Worker・image・影のバケットだけ）

### Added — 段階 3 PR8d: ゲートが pass の木を影の R2 に版として書く、ゲートの時間の内訳（Refs #890 #889 #875）

- ゲートのある影の run で Container のゲートが `pass` のとき、影のバケット `paperpilot-pipeline-shadow` に `objects/sha256/<hex>`（判定の木の配るファイル）と `releases/shadow/<時刻>-<版 ID>.json`（`paperpilot-release-v1` の目録）を書く。どれも create-only（object は同じ中身なので「ある」で成功、目録のキーは run から決まる）。目録は object の後、要約が届いてから、判定の `tree`・`files_sha256` と下書きが一致し、すべての object がそろったときだけ。`/status` の `release` に結果（`written`・`exists`・`skipped` と理由）
- 目録は pipeline の `validateManifest` と Publisher DO の `checkVersionManifest` の両方を通る形（`data_commit` = `base_tip` = T、`build_epoch` 0、`image` は null。null を許すのは shadow のチャネルだけ）
- #889: 要約の `gate_verdict` に `tarball_bytes`・`unpacked_bytes`・`fetch_ms`・`restore_ms`・`gate_ms`
- 本番は変わらない（指し先・Publisher DO・ref・公開には触れない。`gate` の無い開始は今までどおり。pipeline の Worker と影のバケットだけ）

### Added — 段階 3 PR8c: Container の中のゲート、判定と木・目録の結びつけ（Refs #884 #875 #878 #881）

- 影の生成の開始に `gate: {tip, tree}` を付けると、Container が書いたテーマを T（develop の先端）の上で publish の形のゲートに通し、要約を run の要約の `gate_verdict`・`/status` に、判定の JSON を R2 の `gate.json` に置く（報告だけ）。T の木は public な repo の source tarball から作り、`git write-tree` が `tree` と同じでなければ判定しない。egress はその run にだけ `codeload.github.com` のこの repo の `tar.gz/` を GET で開ける。image に git を足した
- ゲートの判定に `files_sha256`（配るファイルの `<sha256> <path>` を path 順にした文の sha256、`@paperpilot/core/served-paths` の `servedFilesDigestText`）を足した
- Publisher DO: 判定の `mode` を仕事の形と照らし（publish・rebuild = publish、ingest・`retry_rollback` = ingest）、handback 以外は判定がいつも要る。`ledger_created` で commit の木を `gate.tree` と、`prepare_commit` で目録の `files` の要約を `gate.files_sha256` と突き合わせる
- #878 (b): `clear_rollback_hold` の `reverted_tip` を次の作り直しの先端に結びつけ、違う先端は 409 `tip_not_reverted_tip` で拒み知らせる。先端が進んだら確かめ直して同じ `rollback_id` で clear をもう一度呼んで結び直す
- #886 のレビューの直し（#887 から移した）: 自動修復はロールバックの版・結びつきの先端から作っていない版・判定の無い版を切り替えない。悪い ingest・rebuild の先端 T も悪い commit に数える（両方の channel）。結びつきは channel ごとに 1 つ（行 `revtip:<channel>`、後の clear が上書き）で、`ledger_created`・`prepare_commit` でも照らし、修復の切り替えでも使い切る。`claim` がロールバック以外の仕事に `reverted_tip` を渡す。egress の `codeload.github.com` は `/<repo>/tar.gz/<40 hex>` の形だけ。Container のゲートは広げた大きさ 2 GiB・復元 10 分・ゲート 30 分の上限（`too_large`・`timed_out`）
- #886 の再レビューの直し: ロールバックが始まると、その channel の `reverted_tip` の結びつきを消して `reverted_tip_dropped` で知らせる（後の成功したロールバックを越えて、それが悪いと名指した先端に作り直しを縛っていた）。clear と結び直しは channel のすべてのロールバックの記録の悪い commit と照らす。Container のゲートのコマンドはプロセスグループごと期限で殺す。egress の `codeload.github.com` はクエリ文字列を拒む（`query_not_allowed`）
- 本番は変わらない（Publisher DO は `PUBLISHER_ENABLED` が無いので無効、`gate` の無い開始は今までどおり、GitHub の publish の判定とバイトは gateParity の 13 組で同じ）

### Fixed — ゲートの G4(b) と fixture の穴、削除の commit の記録（段階 3 PR8c の分割 1、Refs #884 #881 #875）

- G4(b) は監査の fixture の監査済みテーマを全部見る。fixture に項目があるのに配っていないテーマ（監査済みテーマを消して fixture を残した。削除が `cursor..T` の外だと前は通った）を落とす。人の手の正しい削除は同じ PR で fixture の項目も消す
- fixture に同じ `theme:<slug>` の項目が 2 つ以上あれば G4 で落とす（読み手はどれも後の項目が勝つ）
- 判定の JSON に `removed_by` を足した: `removed` の各パスを消した commit（PR の commit）と T の first-parent の列でそれを入れた commit（merge）の SHA・作者
- 今の GitHub の promote・publish の判定とバイトは変わらない（gateParity の publish の 13 組の表が直す前と一致）。ingest の 3 組を本物の CLI で足した（11 組）。本番は何も呼ばない

### Added — 段階 3 PR8b: ゲートの CLI の ingest の形（Refs #880 #875 #718 #782）

- `gateCli.ts --mode ingest`（候補なし）: T の worktree で集計 3 つだけを T の `as_of` で作り直してゲートを流す（design 57 §5.2）。T にすでに入っている削除（人の PR）は拒まず判定の `removed` に記録し、G4(a) は `--cursor..T` で監査済みテーマの `lineage.json` が変わったら fixture の項目も変わったとき（再監査）だけ通す（その G3 は `allowReaudit`）。ingest では監査済みテーマの落ちを帰さない（`slug: null`、I6）
- 判定の JSON に `mode`・`cursor`・`removed` を足した（Publisher DO の `parseGateSummary` が `mode` を要る）
- 今の GitHub の promote・publish の判定とバイトは変わらない（gateParity の publish の 13 組がそのまま通る。ingest の 5 組を本物の CLI で足した）。本番は何も呼ばない
- レビューの直し（#881）: 再監査は fixture の項目が `cursor..T` で変わり、かつ T の項目の `input_sha256` が T の `lineage.json` の sha256 と同じときだけ数える（`reviewed_at` だけの変更や、再監査の後の見ていない変更を通さない）。G4(b) をゲートの中で見る（作り直した品質表で、配っている監査済みテーマが `audited`・`golden_fixture` `passed` のまま）。基点 ≤ cursor ≤ T を要る。本物の CLI の組を 3 つ足した（PROBE1・PROBE2・正しい再監査）
### Fixed — ロールバックの hold の外し方の前からの穴（Refs #878 #876 #875）

- `clear_rollback_hold` は確かめた先端 `reverted_tip` がいつも要る。計画まで進まずに stuck になったロールバック（`done(failed)`・リースの使い切り・オペレーターの印・孤立した記録）は `held_slugs` が空のままで、`confirm_ref_reverted: true` だけで外せ、次の取り込みが悪い版の足したファイルをまた配れた。今は 409 `reverted_tip_required`
- slug を絞ったロールバックの `done(held)`・`done(stuck)` は、その slug 以外の `held_slugs` を 409 `held_slug_outside_rollback` で拒む
- 古い `reverted_tip` を次の取り込みの先端に結びつけるのは PR8c（#878 (b)）。本番は変わらない（Publisher DO は `PUBLISHER_ENABLED` が無いので無効のまま）

### Changed — 段階 3 PR8a: ロールバックの revert の計画を 1 つに、ロールバックの版はゲートの判定を DO が確かめる（Refs #876 #875 #718 #782）

- design 57 §12 の「PR8 で扱うこと」(1)〜(4) のうち App の要らない部分。pipeline の `planRevert` と Publisher DO の `planRollbackRevert` を `@paperpilot/core/rollback-plan` の 1 つの関数にし、仕事の終わり方（stuck ＞ held ＞ unchanged ＞ revert）も同じ関数（`revertOutcome`）で決める。pipeline の側に無かった S3 の止め（監査済みテーマの `lineage.json` が Vp の後に変わった・Vp にあり人が develop で消したパスを生き返らせない）が入った
- **見つけた誤り**: DO の側の S3 の「悪い版の後に develop で消えたパス」は、悪い版が**足した**パスを人の PR が消した場合（D-57-16 の外し方そのもの）も止めにしていた。`retry_rollback` の仕事がいつまでも stuck になり、held のロールバックが終われなかった。Vp にあるパスだけを止めにした（develop の計画で再現して確かめた）
- DO: `done(stuck)`（ロールバックだけ、拒んだパスを記録に残す。I6 の止めは立てない）。ロールバックの仕事の版は `register_version` にゲートの判定の要約（`paperpilot-gate-verdict-v1` の mode・G1〜G10・tip・木）が要り、G1〜G10 がすべて passed で tip が版の基点と同じでなければ commit・切り替え・`done(held)` を拒む。`retry_rollback` の仕事は ingest の形の判定でなければ拒む
- 監査済みのディレクトリに後から足された `lineage.json` 以外のファイルは監査の fixture に結びつけない（★、fixture の `input_sha256` は `lineage.json` だけ）。G1・G2 は今どおり。fixture が別のファイルの sha を持つようになったら落ちるテストを足した
- **レビューで見つけた誤り（#877）**: revert の計画が stuck と held を同時に持つとき、`done(stuck)` が held のテーマを記録しなかったため、`clear_rollback_hold` が `confirm_ref_reverted` だけで通り、次の取り込みが悪い版の足したファイルをまた配れた。`done(stuck)` に `held_slugs`（必須、空でも可）を足し、記録に残して `reverted_tip` を要るようにした。held のテーマを持ったまま `done(unchanged)` で終わるロールバックは `rollback_unchanged_after_hold` で知らせる。性質のテスト（core 3000 件・DO の列 60 本）を強めた
- 公開の基準・本番の公開・Pages・GitHub への書き込みは変わらない（Publisher DO は `PUBLISHER_ENABLED` が無いので無効のまま）

### Fixed — 問い合わせの無い間のあとで Container の run が SIGTERM を受けていた（Fixes #869、Refs #758）

- Container の「何分 DO に呼び出しが無くても止めない」時間（`setInactivityTimeout`）は Durable Object の**その instance だけ**の設定で、作り直された instance は持たない（Cloudflare の文書: 作り直された DO は timeout なしで始まる。Container が動いているなら constructor で設定し直す）。これまでは start した instance だけが設定していたため、誰も呼ばない間（140〜170 秒）にその instance が退避されると、次の `/status` で作られた新しい instance には timeout が無く、その呼び出しが終わって少しで Container が止められていた（exit 143、#869 の 2 本）。始めから 20 秒ごとに問い合わせた run は最初の instance が残り、最後まで動いていた。
- `PipelineContainer` の constructor（Container が動いているとき、`blockConcurrencyWhile` の中で）と `status`・`alarm`・要約の受け取りの先頭で、同じ timeout（90 分）を設定し直す（`resumeInactivityTimeout`）。90 分の上限の alarm はそのまま。テスト（`inactivityTimeout869.test.ts`）は instance の作り直しを模した形で、直す前は落ちる。本番の Worker・公開データは変わらない（影の pipeline Worker だけ。deploy は `pipeline-deploy.yml`）。

### Fixed — S2 の 429 が多い capture の再生が snapshot に無い要求で落ちていた（Fixes #868、Refs #758 #864）

- S2 の参照リストの先読み（#669）は、歩きの「待ち」（arXiv の 15 秒の pacer の待ち・429 の後の待ち）の間だけ、時計で測った残りの時間に収まるときに送る。どの論文まで先読みが届くかは待ちが実際に何秒続いたかで決まり、ネットワークのある capture と、すぐ答えが返る再生とで変わる。S2 の 429 が多いほど待ちが多く、先読みが capture と違う要求を送る（snapshot `acc5-20261223` の mixture-of-experts は先読みの要求 23 本→17 本で `paper/search/match` の要求が、vision-transformer は先読みが capture では送らなかった `ARXIV:2102.04306/references` を送って exit 7。どちらも出力の lineage は同じだった）。#854 の arXiv の種ページの先読みと同じ種類。
- オフラインの capture・再生（`PAPERPILOT_OFFLINE_CAPTURE` / `PAPERPILOT_OFFLINE_REPLAY`）では S2 の先読みをしない（`s2ReadAheadForRun`）。歩きが自分で各リストを取る。出力は同じ（#669 のテストが先読みのあり・なしで同じ lineage を固定している）。ふだんの生成（オフラインでない run）は今までどおり先読みする。公開データは変わらない。直した後は image を deploy して新しい `snapshot_id` で capture し直す（古い snapshot は先読みありで取ったもの）。

### Security — apps/api の hono を 4.13.28 に（Fixes #872）

- `hono` を `^4.13.26` から `^4.13.28` に上げた（4.13.27・4.13.28 のセキュリティ修正: GHSA-mw99-gmf7-9h45〔HEAD の要求で streaming body を cancel しない、high〕、GHSA-fp85-3h2p-83r3、GHSA-4g8q-x826-x59j、GHSA-wc4m-2pcm-27j4、GHSA-35wx-x9pq-979x、GHSA-w7f3-43qv-6mx9、GHSA-j3r2-rrfw-mq2r ほか）。本番の設定（`wrangler.jsonc`）の `wrangler deploy --dry-run` で bundle が作れることを確かめた。公開データ・ふだんの生成は変わらない。

### Fixed — snapshot-capture の run.json の step が bash の文法の誤りで必ず落ちていた（Refs #864）

- `snapshot-capture.yml` の「Write run.json」は単引用符で囲んだ `node -e '…'` の中に、JS のコメントのアポストロフィ（#860・#864 で足した「runner's」「run's」）があり、引用がそこで閉じて bash が step 全体を拒んでいた（run 51223343193 の flash-attention）。#861 の後の capture は run.json を書けず upload もされない。コメントからアポストロフィを外し、すべてのワークフローと setup-pnpm の bash の `run:` を `bash -n` で確かめるテストを足した。

### Changed — 埋め込みのずれの測定の失敗のログを固定の文だけに、flash-attention のずれの原因の見立て（#864 の後、Refs #864）

- 埋め込みのずれ・batch の影響の測定が失敗したとき、ログに出すのはこのモジュールが自分で投げた固定の文（数字と固定の名前だけ）だけにし、ほかの失敗（JSON の読み込み・ONNX の実行など）は失敗の種類の名前だけを出す（trace には論文の要旨が入るため）。1 KiB の run の要約の最悪の大きさのテストを、Worker が受け付ける一番長い値（6 桁の小数の一番長い形、上限の数、`degraded_classification`・`unaudited`）で確かめる形にした。
- design 56 §4.1: #860 の「batch の違いが原因」の文に取り消しの印をつけ、flash-attention の 0.0129 は (ii)（capture のジョブだけ別の x64 の CPU）の方が起こりやすいと書いた。ふだんの生成・公開データは変わらない。

### Changed — 埋め込みのずれを CPU の差だけにし、batch の影響を別に報告（#864、Refs #860 #758）

- 再生の trace（v2）に embed の呼び出しの区切り（文の番号）と batch の大きさを記録し、ずれの計算し直しは空の cache の capture と同じ batch（呼び出しごとに初めての文を 16 本ずつ）で埋め込む。q8 のモデルは同じ batch に入る他の文で数値が変わるので、これで `embedding_drift` は CPU の差だけを測る。
- `batch_sensitivity`（同じ文を 1 本ずつ埋め込み直し、同じ機械の run の batch と比べた最大の差・最小のコサイン・判定が変わる数・batch の数・時間）を足した。再生の報告・`snapshot-capture.yml` の `run.json` と step summary・Container の run の要約と /status に出る（報告だけ）。`run.json` の `capture.cpu` に capture の CPU 名も残す。
- ふだんの生成・公開データ・監査済みテーマは変わらない（記録は `PAPERPILOT_OFFLINE_EMBEDDING_TRACE` の再生だけ、batch は 16 のまま）。Mac での batch の影響と案 A（1 本ずつ）・D（fp32）の費用の実測を design 56 §6.2.1 に書いた。flash-attention の Container のずれ 0.0129 は再生の batch の違いでは説明できないことも分かった（§4.1 の #864 の訂正）。

### Changed — 埋め込みのずれの報告の後始末（#862、Refs #860）

- `driftAfterReplay`: trace が JSON として読めないとき（SyntaxError）はエラーの名前だけをログに出す（解析のメッセージは trace の中身＝論文の文を引用しうる）。テストを足した。
- `computeEmbeddingDrift`: 「判定が変わる論文」は門ごと・論文ごとに 1 件の一次の数（同じ門で何度判定されても 1 件、1 回でも変われば変わった扱い）だと注に書いた。数え方は変えていない。
- runbook に参照ベクトル `topicEmbeddingReference-v1.json` の作り直しの手順を書いた（runner だけで `--write`、ブランチだけの一時ジョブ、biome で整形、マージ前に一時ジョブを外す）。design 56 の CPU 名（EPYC 9V74 / 9V45）を run ごとに書き分けた。ふだんの生成・公開データ・監査済みテーマは変わらない。

### Added — 埋め込みの数値のずれを測る（#860、Refs #856 #758）

- #857 からオフライン再生は capture のベクトルを使うので、バイト一致は「Container が runner と同じ埋め込みを計算するか」を確かめなくなった。そこで数値そのものを測る。`container-image.yml` のネットワークなしの検査で、決まった 5 つの文を image のモデルで埋め込み、GitHub の runner で計算して固定したベクトルと比べる（各成分の差 ≤ 1e-3、コサイン ≥ 0.9999。超えたら失敗）。
- Container の再生のあと、包みが再生の話題の門が使ったベクトルを全部 Container のモデルで計算し直し、要約（/status）に `embedding_drift`（最大の差・最小のコサイン・判定が変わる論文の数など）を入れる。報告だけで失敗にはしない（1e-3 / 0.9999 を超えたら警告）。`snapshot-capture.yml` の runner の再生も同じ報告を `run.json` と step summary に出す。再生がモデルで計算した本数もログに出す。Mac で flash-attention の snapshot を再生すると、最大の差 0.0121・判定が変わる論文 130 本中 1 本（出力はバイト一致のまま）。
- `readFrozenEmbeddings` は凍結したベクトルを 1 本ずつ確かめ（ピンしたモデル・revision、ファイル名、有限の数 384 個）、1 本でもおかしければ snapshot を拒む。凍結は名前だけでなく中身でも判断する。ふだんの生成・公開データ・監査済みテーマは変わらない。

### Changed — 段階 2 の受け入れ (1) の「公開中の版と一致」を参考に、段階 2 を完了に（#858、Refs #758 #849）

- design 56 §4.1: 受け入れ (1) の必須は「同じ snapshot から GitHub の runner と Container の出力がバイト一致」だけにし、監査済み 4 テーマの公開中の `lineage.json` との比較は参考にした。公開中の版は 2026-10-11 のデータから作られ snapshot が無く、publish guard が監査済みテーマの作り直しを必ず止める（実測 4/4 が `blocked`）。runner と Container は snapshot `acc3-20261223`（run 51176571244）で 4/4 テーマ `identical`。段階 2 を完了にした（runbook の判定の表も）。
- #855・#857 のマージ後の Opus レビューの結果（合格。ふだんの生成・公開データ・監査済みテーマ・強い関係の規則・公開の基準は変わらない）と提案を記録した。#857 の後のオフライン再生は埋め込みを計算しないので、Container の CPU での数値は許容つきの比較で別に確かめる（次の PR）。§6.2 の「埋め込みの数値」の行も直した。

### Fixed — オフライン再生: 埋め込みのベクトルも snapshot に凍結する（#856、Refs #849 #758）

- 話題の門の埋め込み（q8 モデル）の数値は CPU で少し違い、同じ snapshot でも runner と Container（と Mac）で境目の 1 本の採否が変わって `meta.completeness.expansions_attempted` が 13 と 12 になった（最後のノード・辺は同じ）。capture の終わりにその run で計算したベクトルを `embeddings.json` として snapshot に入れ、再生ではそれを再生用のキャッシュに戻してモデルを動かさない。壊れたファイルは何も変える前に拒む。ふだんの生成は変わらない。

### Fixed — オフライン再生: capture・再生では arXiv の種ページを先読みしない（#854、Refs #849 #758）

- 先読みがどこまで進むかは時間しだいで、Container の再生が capture に無い arXiv のページを求めて exit 7 で止まった（Flash Attention）。`PAPERPILOT_OFFLINE_CAPTURE` / `_REPLAY` のときは先読みを止め、要求の並びを本体の歩き方だけで決める。ふだんの生成は変わらない。

### Fixed — 段階 2: #850 のレビューの続き（#851、Refs #849 #758）

- `snapshot-capture.yml`: 秘密を使うジョブは develop からだけ動く（`if: github.ref == 'refs/heads/develop'`、テストで固定）。
- 実行記録: 要約が無いとき、起動から 60 秒を過ぎて `running:false` と読めただけでは `unknown` で閉じない。前に `running:true` を見た記録（`runningSeenAt`）か、90 分の天井を過ぎたときだけ閉じる。アラームも証拠が無ければ閉じずに 30 秒後に見直す。
- Container の snapshot 取得: 本文を流しながら sha256 を計算し、上限を超えたら読むのをやめる。content-length と実際の長さが違えば失敗。
- runbook: snapshot の upload が終わったらすぐ `PIPELINE_ENABLED` を消す（Container の再生の直前にまた入れる）。

### Added — 段階 2: オフライン再生の snapshot を Container へ・実行記録の締め（#849、design 56 §4.1、Refs #718 #758）

- 実行記録: `/status`・要約・アラームのどれからでも `endedAt`・`outcome` を書く。前は `monitor()` の後始末だけが書き、Durable Object の実体が入れ替わると `running:false` のまま空で残った（#758 の比較の記録）。要約の後はアラームを 30 秒後に早め、天井より前は動いている間かけ直す。締めても天井のアラームは消さない。
- snapshot: `snapshot-capture.yml`（手動だけ・公開なし）が監査済み 4 テーマを `--now` 固定で capture し、決定的な tar.gz と sha256 にして、ネットワークの無い namespace で同じ tar を再生し `--require-identical` で比べ、公開中の `lineage.json` とも比べ（参考）、pipeline Worker の `PUT /api/pipeline/snapshot`（`PIPELINE_TOKEN`、create-only、R2 が sha256 を確かめる）で R2 の `snapshots/<theme>/<id>/` に置く。snapshot は artifact にしない。
- Container: start の本文に `snapshot`（`snapshots/<slug>/<id>/` だけ）。外へのホストを 1 つも登録せず、Pacer も鍵も無しで起動し、包みが `GET /v1/snapshot` で取り、sha256 を確かめて厳しく展開し `PAPERPILOT_OFFLINE_REPLAY` で再生する。要約に復元の時間 `restore`（ms）。
- CLI: `--now`（capture・replay のときだけ。他は exit 2）。包みの `PAPERPILOT_RUN_*` は CLI に渡さず、動きのフラグにも数えない。比べる CLI に `--require-identical`。
- `expansions_attempted` 13 対 12 は数え方の不具合ではない（キャッシュに無かった関係の一覧の数で、削る前の途中のグラフの大きさに従う）。design 56 §4.1 に記録。

### Changed — 段階 2: 影の R2 の木を「一度だけ・書けた物だけ」にする（#847、#846 のレビュー、Refs #845 #758）

- 書き込みは head の後の put ではなく、R2 の条件付き put（`If-None-Match: *`）1 回。既にあれば null で `exists`。`manifest.json` も同じ。
- start は、その runId の `shadow/<slot>/<runId>/` に（どちらの slot でも）もう物があるか、slot の記録が同じ runId なら 409 `run_id_used`。R2 の一覧が失敗したら 503 `shadow_check_failed`（分からないまま始めない）。
- 要約を記録した後はアップロードを受けない（409 `summary_recorded`）。manifest は書き込み中の put を待ってから（最大 60 秒）、保存できた物だけを `files` に、待ちきれなかった物を `notStored` に載せる。包みは答えの無い PUT（時間切れ・通信の失敗）をログに出して 3 回まで再試行する。
- 比べる CLI: manifest があるときは `lineage.json`（と、取り出したなら `result.json`・横のファイル）が manifest に載っていなければ exit 3。

### Added — 段階 2: 影の生成の出力を R2 に残し、GitHub のビルドと比べる（#845、design 56 §4.1、Refs #718 #758）

- pipeline Worker（`wrangler.pipeline.jsonc` だけ）に R2 の binding `SHADOW_R2`（非公開バケット `paperpilot-pipeline-shadow`）。Container の包みが CLI の後で出力の木（`lineage.json`・`result.json`・許可リストの横のファイル）を、要約と同じ Container の中だけの名前（`PUT /v1/output/<名前>`）で送り、Worker が sha256・サイズ・秘密の値を確かめて `shadow/<slot>/<runId>/` に書く。要約の時に `manifest.json`。`/api/pipeline/status` に `r2`（接頭辞・キー・sha256）。公開はしない。
- 比較の CLI `apps/pipeline/src/parity/shadowParityCli.ts`（ノード・辺・強い関係の差、バイト一致、publish guard の段階）。`pacer-measure.yml` に `container_parity`（Container と同じ入力で GitHub 側を作る）。
- 本番の Worker と bundle は変えていない（pipeline Worker は手動の deploy だけ）。

### Added — 段階 2: Container の影の生成を GitHub のビルドと比べられるようにする（#841、design 56 §4.1、Refs #718 #758）

- `POST /api/pipeline/start` の本文に許可リストの `features` を足した。`arxiv_html`・`arxiv_html_max_fetches`・`crossref_references`・`dblp_venues`・`s2_descendant_search` の 5 つだけが、それぞれ `PAPERPILOT_ARXIV_HTML`・`…_MAX_FETCHES`・`PAPERPILOT_CROSSREF_REFERENCES`・`PAPERPILOT_DBLP_VENUES`・`PAPERPILOT_S2_DESCENDANT_SEARCH` になる。値は `on`/`off` と 1〜120 の整数だけ、ほかは 400 `invalid_features`。Container の環境を設定できる道はこれだけ。egress の DBLP は `/sparql` だけに絞った（4 つのホストは既に許可されていた）。
- Container の終了コードを記録する: `exited` = 0、`failed` = 0 以外（`exitCode`）か Container の異常（`null`）、見ていないうちに終わった run は推定の `exited` ではなく `unknown`。
- Container が走らせるのを小さな包み `containerRunCli.ts` にした（image の CMD も）。テーマの CLI を `--result-json` つきで走らせ、要約（終了コード・状態・ノード数・エッジ数・公開の段階・実時間）を 1 行で出し、Container の中だけの名前 `run-result.paperpilot.internal` へ送る。DO が run ごとに intercept を登録し、Worker の `RunResult` が DO に渡す（route・公開のホスト名・token なし。外への入口を増やさない）。`/api/pipeline/status` が `exitCode` と `summary:{nodes,edges,gate,duration,status}` を返す（秘密は含まない）。
- 本番の Worker・deploy は変えていない（pipeline Worker は手動の deploy だけ）。

### Security — egress: Container から Pacer への `consume` を拒む（#823、design 56 §5.6）

- pipeline Worker の egress で、Pacer origin への要求を reserve・commit・cancel の完全一致 path に絞り、クエリ（403 `egress_query_not_allowed`）と、本文のキー（どの深さでも）・クエリに `consume` を含む要求（403 `egress_consume_not_allowed_from_container`）を拒む。本文は UTF-8 の JSON の object だけ通す（400 `egress_pacer_body_invalid`）。intercept 自身の consume（DO 直呼び）は変わらない。本番の Worker はこのモジュールを使っておらず、pipeline Worker は未デプロイなので本番への影響はない。

### Docs — README の workflow の本数（20 → 23）と secrets 表を実態に合わせた（#821）

- GitHub Actions の表に `container-image.yml`（パイプラインの image に触る PR・手動）・`pipeline-deploy.yml`（手動のみ）・`pacer-measure.yml`（手動のみ）の 3 行を足し、「workflow は 20 本」を 23 本に直した（develop の `.github/workflows/*.yml` の本数と、README の 2 か所の数字と、表の行数が一致）。起動の列は各ファイルの `on:` 節で確かめた。
- secrets 表に `PAPERPILOT_PACER_TOKEN`・`PAPERPILOT_PIPELINE_TOKEN`（登録済み）と environment `cloudflare-pipeline-deploy` の `CLOUDFLARE_PIPELINE_DEPLOY_TOKEN`（未登録）を足し、リポジトリの変数（`PAPERPILOT_PACER_URL` など 4 つ）の表を加えた。名前は `gh secret list` / `gh variable list` の出力と一致（値は書いていない）。
- 冒頭の「本番はまだ何も移っていません」を design 56 の現状に直した: 段階 1 の全体 Pacer は本番の Worker で有効。段階 2・3 はコードの大部分が develop にマージ済みだが、まだ使っていない（pipeline Worker は未デプロイ、Publisher の端点は 404）。
- CLAUDE.md には同じ食い違いが残っている（保護ファイルのため別途）。コード・workflow の変更はなし。

### Added — 段階 2: pipeline Worker の deploy 用ワークフロー（手動実行だけ）と #817 の追補（#819、Refs #718 #758 #816）

- `.github/workflows/pipeline-deploy.yml`: `workflow_dispatch` だけ。environment `cloudflare-pipeline-deploy`（環境の secret `CLOUDFLARE_PIPELINE_DEPLOY_TOKEN`）、develop だけ、concurrency `pipeline-deploy`（取り消さない）、`contents: read`。runner で `wrangler deploy -c wrangler.pipeline.jsonc`（image の build・push）、`sync_secrets`（既定 true）なら GitHub の secret から Worker の secret 5 つを標準入力だけで登録。`PIPELINE_ENABLED`・`EGRESS_PACER_ENABLED` は書かない。最後に secret の名前だけを一覧し、`/api/pipeline/status` が Worker の 404 であることを確かめる。`wrangler.jsonc`・`paperpilot-themes` には触れない。契約テスト `r819-pipeline-deploy.test.ts`（fake の pnpm で値が argv・出力に出ないことも確かめる）。
- #817 再レビューの提案: stop・alarm は Container を止めた後、記録の `runId` が同じときだけ alarm を消す（destroy の間に入った新しい run の上限を消さない）。start の失敗で戻す前回の記録に `endedAt` が無ければ `exited` で閉じる。`container.start()` の後の失敗（`monitor`・`setInactivityTimeout`）はログにして 202 を返す（`blockConcurrencyWhile` の外へ投げない）。start の途中の `stop` は 409 `starting`。
- runbook: deploy・有効化・kill switch の手順とトークンの権限（Containers Edit・Workers Scripts Edit）。

### Added — 段階 2 PR4: egress の配線と Container の設定（本番は変えない）（#816、design 56 §4.1・§5.5、Refs #718 #758）

- 別の Worker `paperpilot-pipeline`（`apps/api/wrangler.pipeline.jsonc`、`src/pipeline/`）: Container つきの Durable Object（`durable_object` の scheduling policy、image は `docker/pipeline/Dockerfile`、slot は `shadow-0`・`shadow-1` の 2 つまで）、許可リストのホストごとの outbound intercept（`registeredHost` を props で渡し、最後に `*` を拒む）、`POST /api/pipeline/{start,status,stop}`（`PIPELINE_ENABLED` が `1` でなければ 404、bearer の `PIPELINE_TOKEN`）。Container は `enableInternet: false`、コマンドの先頭は CA を読み込む image の entrypoint、1 run は 90 分で必ず止める。
- Container の env は鍵の置き字だけ（秘密の値は入らない）。全体の Pacer の origin と token が無ければ start を拒む。egress は本番の Pacer DO を cross-script binding で使い、`EGRESS_PACER_ENABLED` が `1` のときだけ予約を確保してから送る。consume の `sendWithinMs` が負なら送らない（429 retry）。
- pipeline: Container の中だけ（`PAPERPILOT_EGRESS_PACER_HEADER=1`）、S2（鍵つき）と arxiv.org の要求に Pacer の予約 ID のヘッダー `x-paperpilot-pacer-reservation` を付ける。`PAPERPILOT_PACER_RUN_ID` で run を見分ける。GitHub の run は 1 バイトも変わらない。`PAPERPILOT_EGRESS_*` はオフライン再生の動きのフラグに数えない。
- 本番の `wrangler.jsonc` には何も足していない（Dockerfile を指す Container は deploy のたびに image を build・push するため）。本番の bundle は変更の前とバイト一致。deploy・資源の作成・secret の登録はしていない（design 56 §5.5 の表）。
- #817 の Opus レビューで直した: Container のコマンドは `node --import tsx <CLI>`（`pnpm exec tsx` は corepack の shim がネットワークなしで pnpm を取りに行き落ちる。`container-image.yml` がそのままのコマンドをネットワークなし・USER node で走らせて確かめる）、run の記録と 90 分の alarm を `start()` の前に書き失敗したら戻す、start を 1 つずつにする（`StartGate`＋`blockConcurrencyWhile`、start の途中の stop も断る）、alarm の `timed_out` が `destroy()` による `failed` に負けない。`EGRESS_PACER_ENABLED` は Container の run が 0 本のときだけ切り替える（runbook・design 56 §4.1）。Container からの Pacer の経路を絞る TODO は design 56 §5.6。

### Removed — #791 の待ち行列の実験を片付け（#815、Refs #791）

- 使い捨ての `exp-791-pages-queue.yml`・`exp-791-release.yml` とそのテストを削除し、`EXPECTED_WORKFLOW_FILES` から外した。実験（run 50582400211）は期待どおり: run 名で選んだ待ち中の caller run だけを取り消せ、theme-on-demand 役と holder は成功、FIFO も保たれた。結果は #791 に記録。

### Fixed — 段階 3 PR8 の前の硬化: #806 のレビューの提案（#808、design 57 §12、Refs #782 #805）

- 毎日の検査: develop が force-push・巻き戻しで前回の先端を含まなくなったら `develop_rewritten` を出す。遡りに問題のある ref の anchor は進めない（`CollectOptions` に明記し、コードで強制）。`cf/shadow` が消えても最後の先端を anchor に残す。compare に `total_commits` が無いときは `walk_incomplete`。
- Pages Function（本番では off のまま）: path をデコードして `new URL(…).pathname` で正規化してから P を見る。大文字小文字の違い・`%2F` の陰のドットの区切り・`%5C`・末尾の `/` などで P に当たるのに P そのものでない要求は 404。今配っているファイルはすべて 200 のまま（テストで確認）。
- 書き込みの許可リスト: `cf/shadow` の `PATCH` は `force: false` が必須。owner/repo の名前に `.` と `..` を許さない。token の取り消しは 5 秒で打ち切り、失敗をログに出す。

### Fixed — S2 の intents の並びを固定して、作り直しによる家系図の揺れを無くす（#778、Refs #742 #755）

- Semantic Scholar は同じ引用の `intents` を毎回違う順で返すため、同じ条件で作り直しても `edges[*].citation.intents` の並びと、heuristic 辺の `provenance.evidence.sha256` が変わっていた。`canonicalIntents`（重複のない昇順。`null` と `[]` は区別する）を `knownIntents`（`citation.intents` の出力）と `heuristicEvidenceInput`（テーマ版・会議版）で使い、取り込み（`fetchRelated`・`s2Expansion`・`s2Citations` の保存する pair・`editionLineage`）でも揃えた。ラベル・確信度・引用文・LLM のプロンプトと分類キャッシュの鍵は変えない（公開中の 1,650 辺の intents の全順列で、`classifyS2Pair` の結果と citation 全体の変化は 0 件）。次の作り直しで変わり得るのは intents の並び（公開中 249 辺・5 テーマ。うち強い辺 4 本）と、それを読む heuristic 辺の evidence sha だけ。監査済みの 4 テーマに intents を持つ辺は無い。`s2_context_rule` 辺の evidence sha（`s2Relations.ts` の `s2EvidenceSha`・`arxivHtmlStrongEdge`）はキャッシュに保存された並びをそのまま hash に入れるので、今回は変えていない: 新しく取得する pair は取り込みで昇順になり、古い並びでキャッシュ済みの pair は再取得された後に 1 回だけ sha が変わり得る（公開中で非辞書順のキャッシュ pair に乗る `s2_context_rule` 辺は 312、うち監査済みテーマで 49。監査済み 4 テーマは 2026-10-11 以降作り直されていない）。ここまで完全に固定するかは未決（#778 の結果コメントに書く）。
- テーマの ancestors の段で、1 回の展開ごとに追加した paperId と、除いた paperId と落ちた段階（`no-gate-text` / `off-topic` / `folded-or-repeat` / `gate` / `width`）を 1 行のログに出す（#778 の (2) を次の作り直しで読み取るため。原因の特定はまだ）。

### Fixed — 段階 3 PR6・PR7 の硬化: #801・#803・#804 のレビューの指摘（#805、design 57 §12、Refs #782 #799 #800）

- commit の client の書き込みの守りを完全一致の許可リストにした（`POST` の blobs・trees・commits、`ref` が `cf/shadow` の `POST /git/refs`、`PATCH .../git/refs/heads/cf/shadow` だけ）。前の守りを通っていた入れ子の refs のパス・クエリ文字列・`/contents`・`/merges` を probe のテストで固定。`POST /git/refs` の 422 は文言で分ける。
- `withInstallationToken(fn)`: 仕事の token を `finally` で必ず取り消す。
- 毎日の検査: 日付（`since`）ではなく前回の実行が記録した先端から遡る。`cf/shadow` の first-parent の台帳に無い commit、300 ファイル以上で切れた差分、遡りきれないことも知らせる。読むだけの token でなければ拒む。
- Pages Function: デコードすると P に当たる正規でない綴りのパスは 404（静的なコピーを返さない）。古い指し先は 60 秒まで、その後は 503。`manifest_key` の形を確かめる。R2 を信じる範囲を書いた。
- Publisher DO: `held_slugs` のあるロールバックの `clear_rollback_hold` は `reverted_tip` が必須。
- design 57 §12 に PR8 で扱うこと（`planRevert` と stuck の止め方の統一、再試行したロールバックの ingest-mode のゲート、部分的な revert の G1〜G10、監査済みディレクトリに後から足されたファイル）を書いた。
- どれも未配線のコード（本番の動きは変わらない）。

### Fixed — 段階 3 PR5b: #798・#797 のレビューの指摘（#802、design 57 §6 の G4・§7・D-57-16、Refs #782 #796 #795）

- G4(a)（監査済みテーマは publish で変えない）を `lineage.json` だけに絞った。監査の fixture が結びつけるのは `lineage.json` だけで（4 テーマとも `input_sha256` = その sha256）、theme-feeds は監査済みテーマの `feed.xml`・`new-papers.json`・`code-links.json` も毎週 commit している。今の GitHub の promote は G4(a) を見ていないので、公開の基準は変わらない。ingest の規則の形（再監査の PR の fixture の変更があるときだけ）も `gate.ts` の `auditedChangeFailures` に入れた（配線は PR8）。一致のテストの「意図した違い」は無くなり、theme-feeds 型の commit の上の公開が両方で通る組を足した（13 組）。
- 一致のテストで、落ちる組ごとに promote の落ちた場所（エラーの文字列、data-only 表か表の前か）と理由（落ちた CLI の出力）を固定した。`gate.test.ts` の文字列が data-only のテストの選択に拾われていたのを直した。
- D-57-16 の書き直し: ロールバックの revert は、消すことにならない部分（悪い版が変えただけのテーマ）を戻して commit し、悪い版がファイルを足したテーマだけを `held` で保留する（Publisher は消さない。指し先は Vp のまま、`*` の hold は残す）。人の PR が足されたファイルを消した後、運用者の `retry_rollback` の仕事が先端と Vp が同じと確かめて hold を外す。PR5 の「次の仕事が `done(unchanged)` で終わる」という誤った記述を消した。`rebuild.ts` の `planRevert` と apps/api の `planRollbackRevert` は `held` を返し、削除のリストを返さない。
- Publisher DO: `done` の `held`・`retry_rollback` を足した。`clear_rollback_hold` は `reverted_tip` が悪い版の commit なら 409、`reverted_tip` と `confirm_ref_reverted: false` の矛盾は 400、`*` の hold に `rollback_id` を持たせて持ち主を比べ、`held` の記録には効かない。書き込みの失敗の後の読み直しも失敗したら poisoned にして `ctx.abort()`（以後は 503）。`*` の hold が 6 時間立ち続けるたびに知らせる。テスト `apps/api/test/publisher/review-802.test.ts`（9 件、直す前の `src` では全部落ちる）。フラグ `PUBLISHER_ENABLED` は off のまま（本番の動きは変わらない）。

### Added — 段階 3 PR6: GitHub App の commit の client と毎日の検査（#799、design 57 §5.3・§5.7・§8、Refs #782 #718）

- `apps/api/src/publisher/github-app.ts`: App の JWT（RS256、GitHub の PKCS#1 の鍵も読む）、仕事ごとの installation token（本リポジトリだけ・`contents: write` か `contents: read` の 1 つだけ。広い権限が返れば取り消して使わない）、REST の呼び出しと再試行してよい失敗の分け方（5xx・429・速さの制限）。
- `commit-client.ts`: §5.3 の commit（変わった P のファイルだけの tree → 親 `[cf/shadow の先端, T]` の commit → `force: false` の ref の更新）。ref は `refs/heads/cf/shadow` の定数で、ほかの ref への書き込みは拒む。許可リストは P・mode 100644・20 MiB 以下、`handback` だけ §8 の 1 ファイル。`cf/shadow` が無ければ最初の commit で作る（親 `[T の最初の親, T]`）。
- `daily-check.ts`: 毎日の検査（読むだけの token）。App の commit のパスと mode、台帳に無い App の commit（develop と `cf/shadow`）、`handback` の例外、`cf/shadow` が前日の先端を含むこと。
- テストは偽の GitHub（本物の入れ子の木・祖先・fast-forward の規則・token の権限・失敗の注入）で: develop の ref に一度も書かないこと、人工的な `apps/**` の App の commit を見つけること（段階 3 の受け入れの形）、許可リストと P が全 tracked ファイルで一致すること。
- どこにも配線していない（route・Workflow・secret・App は PR8 とオーナーの準備の後）。本番の動きは変わらない。

### Added — 段階 3 PR7: Pages Function（本番では off）と PUB-CF-6 のヘッダーの比較（#800、design 57 §3.3・§3.5・§5.6、Refs #782 #718）

- `apps/api/src/pages-function/`: テーマのデータ（P）を R2 の版から配る Function。版の目録の `files` だけを見て答え（無いパスは 404、静的なコピーには落ちない）、指し先は 10 s キャッシュ、無いパスでの取り直しは 2 s に 1 回まで・取り直しても無いパスは 5 s だけ 404 を覚える、P の外は静的なファイルへ。ヘッダーは今の静的な応答と同じ値を付け直す（PUB-CF-6）。ETag は sha256 で 304 は R2 を読まない。読めないときは 503 `no-store`。
- `_routes.json` は `@paperpilot/core/served-paths` の `servedRouteIncludes()`（`/themes/*` と `/lineage-quality-v1.json`）から作る。
- **本番には入れない（PR8 まで）**: Function のコードは `functions/` ではなく `src/` の下で、本番の deploy の作業ディレクトリ（`apps/api`）に `functions/` は無い。テストで固定（`prod-off.test.ts`）。入っても `PP_THEME_FUNCTION=shadow` でなければ素通り。
- 本番（`paperpilot.pages.dev`）の静的な応答のヘッダーを curl で記録（7 パスと 304）し、Function の応答と比べるテスト（`pub-cf-6.test.ts`）。`_headers` の `/*` の規則とも一致させる。
- `copy-data.ts`・`webArtifact.ts` の feed の slug を 80 文字から P の 64 文字に揃えた（今の最長は 42 文字、コピーされるファイルは 511 件のまま）。
- 本番の配信・Pages の配備・公開の基準は変わらない。

### Changed — 段階 3 PR4 の後続: Publisher DO の再レビューの提案（#795、design 57 §7 の 5・§12 の PR4 の (12)、Refs #790 #782）

- `clear_rollback_hold` は `rollback_id`（hold を立てた stuck の記録）と明示の確認（`reverted_tip` か `confirm_ref_reverted: true`）を必須にし、知らせに残す。外す前に GitHub で戻したか・先端が Vp と同じバイトかを確かめる手順を design 57 §7 に足した。`pending` の仕事の記録への `mark_rollback_stuck` は `force: true` が要る。
- `prepare_commit`・`rollback` は R2 を読む前に使った版の `data_commit`・`build_epoch` を規則に渡し、読んだ後に違えば 409。SQLite の DO の書き込みの失敗の後は `storage.kv.list()` で同期に読み直す。`alarm()` は次の alarm を先に入れる。
- 保持: hold の間は stuck のロールバックの記録を、published の依頼が指す版を消さない。入力の型（`rollback` の `slug`・`bad_version_ids` ほか、`exclude_theme` の `version_id`）は 500 でなく 400。
- テスト `apps/api/test/publisher/review-795.test.ts`（各項目が直す前に落ち、直した後に通る）。フラグ `PUBLISHER_ENABLED` は off のまま（本番の動きは変わらない）。

### Added — 段階 3 PR5: Container のゲートの CLI と、今の promote との一致の証明（#796、design 57 §5.5・§6・§7・D-57-16、Refs #782 #718）

- `apps/pipeline/src/release/gate/gateCli.ts`（`gate.ts`）: develop の先端 T と候補のディレクトリを受け取り、今の promote と同じやり方で木を作り（T に候補を上書き、集計 3 つを §3.4 の `as_of` で作り直す）、G1〜G10 を順に流して、判定の JSON（落ちは `{slug|null, gate, detail}`）と配るパス P の各 sha256 を出す。data-only 表の行は §6.1 の対応で流し、web build と bundle の検査は `pages.yml` の配備の前に回す。まだどこからも呼ばない（本番の動きは変わらない）。
- 一致の証明（`test/system/gateParity.system.test.ts`）: 同じ sandbox の repo と手元の bare `origin` に、固定の候補の組 12 個で今の promote（data-only 表）とゲートの両方を流す。通る 3 組（新しいテーマ・一部のファイルの更新・T と同じ）はバイトも木の id も同じ。落ちる 8 組（縮む・blocked・監査済みテーマの変更・スキーマ違反・許可の外・ファイルの削除・空の候補・未来の凍結の時刻）は両方とも落ち、ゲートはテーマとゲートを示す。意図した違いは 1 組（監査済みテーマの `feed.xml` だけの変更を、新設の G4(a) が落とす）。
- ずれの集合（§5.5）: `gate/driftSet.ts` がゲートと集計の CLI・G8 のテストの import の閉包を作り（261 ファイル）、`drift-set-v1.json` に固定。閉包が変わって固定を直していなければ `driftSet.test.ts` が落ちる。
- 決めたこと: PUB-07・PUB-19（Publisher の空の候補は G1 で拒む。T と同じ候補は通って commit なし）。ロールバックの revert が悪い版の足したテーマを消すことになるときは消さず、stuck＋人の PR（D-57-16 ★a、`planRevert`）。候補は上書き（PR2 の `rebuild.ts` が一部だけの候補を「削除」として落としていたのを直した）。
- #782 の持ち越し: `publisherGates.ts` の照合を部分文字列からコマンドの形の完全一致へ（`promoteHooks.ts` に表の各行の builder を書き出した。表の中身は同じ）。G8 と配備の前のテストの分け方（`dataTestPlace`・`selectGateDataTests`）。served-path の走査を `apps/*`・`packages/*` 全体と `.json` に広げた。`dataOnlyCheckCli` の検査を `checkServedChanges` に切り出した（出す文言と順は同じ）。
- 公開の基準・今の promote と workflow の動き・監査済み 4 テーマのバイトは変えていない。

### Added — 段階 3 PR4: Publisher DO（純粋な規則＋DO の殻、フラグで無効）と模擬のテスト（#790、design 57 §4・§11・§12、Refs #782 #718）

- `apps/api/src/publisher/rules.ts`: design 57 §4 の規則を純粋な関数で。1 本の列（lease は 1 つ、古い lease の書き込みは 409 の fencing、期限切れは 3 回で `failed`＋知らせ）、優先順（rollback ＞ publish（先着順）＞ rebuild ＞ ingest、30 分待った ingest は 1 回だけ publish より先）、取り込みのまとめ（pending の ingest はチャネルに 1 件、rebuild はテーマごとに 1 件）、版の状態（built → committing → committed → flipped／superseded／abandoned）、**台帳は ref の更新の前**（I11、乗せ直しの X′ も）、**目録は ref の更新の前**（§5.1 の 9、N1）、指し先の `(version_id, epoch)` の比較つきの切り替え、`cursor` は「X の親が作り直しに使った先端」のときだけ進む（§5.4）、テーマの除外と 1 日 1 回の入れ直し（I4・I5、監査済み 4 テーマは除外せず帰せない扱い）、帰せない落ちの間は publish を止め 30 分で失敗（D-57-3）、コードのずれの待ち（試しに数えず 30 分まで）、依頼の状態の突き合わせ（§4.4）。
- 自動修復（§4.3）は列の lease の外の DO の操作: 条件 1〜3 を同期で読み直し、条件 4（R2 に目録があり、検証を通り、DO の行と一致し、object がすべてある）は注入した R2 の読み手で確かめる（#782 S4: 非同期の読みの後に hold と指し先を読み直してから切り替える）。ロールバック（§7）は指し先をすぐ戻して hold を立て、epoch を上げ、revert の仕事を列の先頭に入れる。戻し先は過去に切り替えた版・チャネルの ref にある・目録が検証を通る、のときだけ（S2）。悪い版の集合は既定で「戻し先の後に切り替えた全部」、運用者が部分集合を渡せる（S1）。revert のパスの計画（S1 の衝突の記録・入れ直し、S3 の監査済みテーマと人が後で消したパスは手順 3 へ）は `plans.ts`。ref の更新の応答が失われた版は `abandoned` のまま切り替えず、作り直しを入れる（S6）。
- `apps/api/src/durable/publisher-object.ts`: SQLite の DO（Workers Free で使える）。表の行ごとに 1 つのキーで持ち、5 分ごとの alarm で lease の期限と自動修復。段階 3 は `shadow` のチャネルだけを受け付ける。R2 の binding はまだ無い（PR8）ので、目録の検査は閉じた側に落ち、修復とロールバックは何も切り替えない。
- `/api/publisher/:op`: `PUBLISHER_ENABLED` が "1" でなければ素の 404（マージ・配備しても動きは変わらない）。`PUBLISHER_TOKEN` が無ければ 503、bearer が違えば 401、CORS なし。`wrangler.jsonc` の DO の migration は v1・v2 をそのまま残して v3（`new_sqlite_classes: ["Publisher"]`）を足すだけ。v3 の配備の後は `wrangler rollback` で v3 より前に戻れないので、止めるときは `PUBLISHER_ENABLED` を外す。
- テスト: design 57 §11 の Publisher の模擬（偽の GitHub・偽の R2・偽の Container・仮想の時計で本物の DO を動かす）で I1〜I8・I10〜I12 と自動修復・ロールバックの (1)〜(8)（(5) 目録の無い・壊れた・object の欠けた版を切り替えない、(6) 目録の後・ref の前に止まった版は切り替わらない、(7) lease を持つ仕事の間の修復と、その仕事の切り替えの epoch の失敗）、S2・S4・S6。§5.1 の順（台帳 → 目録 → ref → 切り替え）を手順の関数のテストで固定（順の外の手順はすべて拒まれ、状態を変えない）。経路のテスト（フラグ off で全部 404）、`wrangler-config.test.ts`（migration は足すだけ、R2 の binding とフラグは無い）。
- 反例レビュー（FAIL）への対応: ロールバックの記録が「進行中」のまま残らない（`done(unchanged)` で完了・hold を外す、コードのずれの 30 分超・仕事の消えた記録は stuck＋知らせ、運用者の `mark_rollback_stuck`、進行中の拒否は仕事が開いている記録だけ）。DO の書き込みは 1 回のトランザクションで、失敗したらメモリを保存から読み直して 500。`request_id` の形・payload・理由の長さの上限、各表の保持の期限、`prepare_commit` の早い 409（hold 中・epoch が動いた）、目録より先に ref が動いた知らせ、前のロールバックが悪いとした版を行き先にしない。`PUBLISHER_ENABLED` を外しても DO の 5 分ごとの alarm は止まらない（design 57 §12 の PR4 の (10)）。模擬のテスト `review-793.test.ts`（CX1 人が先に revert、CX2 コードのずれ 30 分超、CX4 書き込みの失敗）。

### Added — 段階 3 PR3b: 集計の再現性の測定と promote の検査（#789、design 57 §3.4.1・§3.4.2、Refs #782 #718）

- 測定のスクリプト `apps/pipeline/src/release/version/aggregateReproCli.ts`（読むだけ・再開できる）: develop の集計を変えた commit ごとに、その commit の木から集計 3 つを作り直して元のバイトと比べる。その commit 自身のコードと今のコードの両方で測れる。
- 結果（2026-12-20、P5 の後の 136 件）: 自身のコードで manifest と品質表は 130 件が一致（bot の data の commit 106 件はすべて一致、ずれは人の PR のマージ 6 件（人の commit 30 件のうち））、`_quality.json` は壁時計の時刻を伏せると 135 件（残り 1 件は会議の promote が `_quality.json` を作り直さないため）。今のコードでは 2026-10-20 以降の 75 件がすべて一致。PR2 の後の data の commit はまだ無いので、3 ファイルそろっての一致はその後に数える。
- promote（#787 のレビュー）: 先端の `as_of` で `as_of` が凍結の時刻より上がったとき、候補の `generated_at` が凍結の時刻より後なら拒む（重なりで `timestamp_not_future` の落ちが隠れないように。重ならないときの扱いは今と同じ）。先端の `as_of` が読めないときは `::error::` の注記（失敗にはしない）。
- 公開の基準・監査済み 4 テーマのバイトは変えていない。

### Changed — 段階 3 PR3a: GitHub 側の workflow の手直し（#788、design 57 §9.5・D-57-5/6/13/14、Refs #782 #718）

- `pages-release.yml`: `fast-publish` と `validate` の**最初の step** に `admit`（新しいジョブは作らない、#602）。develop がすでに新しい中身（鮮度の確認のパス）を持つ古い release は、validate・build を走らせずに約 1 分で抜ける。compare API が使えない・判断できないときは今どおり進み、配備の直前の鮮度の確認も残した。
- concurrency: `pages.yml` に `pages-push-develop`（待ちは最新の 1 本）、`theme-on-demand`・`collect-weekly`・`conference-on-demand` の `release` ジョブにだけ呼び出し側ごとの group（`queue: max`、取り消さない。theme-on-demand の生成・promote は今どおり並ぶ）、`data-audit` に ref ごとの group（PR だけ取り消す）。
- `tests.yml`: develop・main への push は commit ごとの group で取り消さない（後の push がコードのマージの tests を取り消さない）。配るパス（P）だけを変える push では動かさない（PR の必須のチェックは変わらない）。
- `regen-themes.yml`（D-57-13）: 候補と promote の許可パスを、この run で変わったテーマのディレクトリだけに絞った。regen の最中に theme-on-demand・theme-feeds が別のテーマや manifest を変えても、regen の promote が「生成の後に develop が変わった」で落ちない。
- `theme-feeds.yml`（D-57-14）: `commit-push` が rebase のたびに `themes-manifest.json` を先端の木から作り直す（別の commit）。並んだ公開で rebase が manifest でぶつかり 3 回とも push に失敗する、を無くした。
- ロールバックの前に待ちの release を取り消す件と #782 の S5 は PR3c（#791）に分けた（今のロールバックの workflow の形では最初の step が列の後ろでしか動かない、取り消すと watchdog が問題として知らせる）。
- 公開の基準・監査済み 4 テーマのバイトは変えていない。テスト: workflow の契約テスト `d57-stage3-pr3a.test.ts`（`admit` の bash を偽の `gh` で流す、regen の package の step を一時の repo で流す、`paths-ignore` を追跡中の全ファイルで P と突き合わせる、`cf/**` で起動する workflow が無い）、`commitAndPush` の実の git のテスト（今の不具合の再現と直った形）。

### Fixed — 段階 3 PR2: 版の形式のライブラリ・promote の `as_of` の規則・`_quality.json` の `--now`（#785、design 57 §12、Refs #782 #718）

- GitHub の promote の `as_of` を design 57 §3.4 の規則 max(凍結の時刻 `PROMOTE_AS_OF`, 先端の `lineage-quality-v1.json` の `as_of`) にした。**先端の `as_of` は CAS・fast-forward でない push の再試行のたびに、その試しで取った先端から読み直す**（今まではループの前に 1 回だけ決めていた）。重なった run で後から promote した run が古い `as_of` で品質表を作り直し、先に公開された別のテーマが `timestamp_not_future` で blocked のまま公開される穴（design 57 §2.4 の 1）を塞ぐバグ修正。凍結の時刻が今＋120 s より先なら promote しない。先端の `as_of` が未来なら警告だけ、読めなければ警告して今までの規則（凍結の時刻）に戻る。`generated_at` は `as_of` に入れない（`timestamp_not_future` は厳しいまま）。
- 重ならない run（先端の `as_of` ≤ 凍結の時刻）では `as_of` は凍結の時刻の文字列そのままで、公開のバイトは今と同じ（新旧の規則で promote した木のハッシュが一致するテスト、実データの品質表で新旧のバイト一致と監査済み 4 テーマの行の一致のテスト）。
- `computeThemeQualityCli --now <as_of>` を足し、promote の集計（`refreshCommandsFor`）と `regen-themes.yml` の候補の集計から渡す（候補の凍結の step を集計の前に移した）。`themes/_quality.json` の `generated_at` が `as_of` になり、同じ入力から同じバイトになる（壁時計を動かしても一致するテスト）。`--now` なしは今までどおり壁時計。表示用の時刻で、公開の基準は変わらない。
- 版の形式のライブラリ `apps/pipeline/src/release/version/`（まだどこからも使わない）: 目録 `paperpilot-release-v1` の型・正準のバイト・検証、自動修復の条件 4 の検査（R2 に目録があり、検証を通り、DO の行と一致し、`files` の object がすべてある）、配るパスの集合 P（`isDataOnlyPath` を唯一の定義として使う）、§5.2 の作り直し（候補による削除は G2 でそのテーマに帰す）、`removed`。
- テスト: `as_of` の性質のテスト（I2）、作り直しと `removed` の性質のテスト（I8）、§2.4 の 1 の再現（2 つの run、古い規則では blocked）、再試行の再現（3 つの run、ループの前に 1 回だけ決めると blocked）、workflow のテスト（`computeThemeQualityCli` は必ず `--now`）。design 57 §15 の「blocked で公開か、promote が止まるか」は「promote は止まらず blocked で公開される」と確かめた。

### Added — 段階 3 PR1: PUB-CF の安全契約と配るパスの集合 P の契約テスト（#784、Refs #782 #718）

- `docs/migration/safety-contracts.md` に段階 3 以降の節: PUB-CF-1〜6 の行（#782 のレビューの提案 S1〜S4・S6 を PUB-CF-3 の義務として書いた）、今の PUB-01〜72 の行き先の表、design 57 §6.1 の data-only 表（PUB-70）の 8 行 → G1〜G10／`pages.yml` の配備の前の表。
- 配るパスの集合 P（design 57 §3.1）を `@paperpilot/core/served-paths` のただ 1 つの定義にし、`dataOnly.ts` の `isDataOnlyPath` はその関数そのもの（判定は今と同じ。本番の動きは変わらない）。ゲートの id と §6.1 の対応のコードの写しは `apps/pipeline/src/release/publisherGates.ts`（まだどこからも動かさない）。
- テスト: `served-path-set.test.ts`（P の中身・URL への写し方・ほかのソースが P を定義し直していない・data-only の集合が P そのもの）、`pub-cf-contracts.test.ts`（PUB-CF-1〜6 がちょうど 1 回ずつ、PUB-01〜72 がすべて行き先の表にある、§6.1 の対応が `validateDataOnlyCommandsFor` の全行を覆い文書と一致する）。

### Docs — design 57: 段階 3 の取り込み・ゲート・版の形式（#782、Refs #718）

- design 56 の段階 3 の前に書く設計（1・2 回目の Opus のレビューは FAIL、直して 3 回目のレビュー待ち）。取り込みは develop の先端から毎回作り直す、`as_of` = max(出来事の時刻, 先端の `as_of`)（`generated_at` の最大は入れず `timestamp_not_future` は厳しいまま）、`_quality.json` の `generated_at` を `as_of` に固定して集計を同じバイトにする、ゲートは今の data-only 表と同じ検査（表の各行 → G# の対応、テーマのファイルの削除を拒む規則は今のまま）、自動修復は `holds`・指し先の `epoch`・最新の台帳の commit を確かめてから、段階 3 は `cf/shadow` への影の commit（取り込みも影で）。要件 I1〜I12 ごとの満たし方とテスト、段階 3 の PR の分け方、決めること D-57-1〜15（オーナー判断は D-57-11 だけ）。
- 2 回目のレビューの止める指摘 N1 を直した: 版の目録を ref の更新の前に書き、自動修復は R2 の目録が検証を通る版だけを切り替える（目録の無い版に指し先が移ると全体が 404 になるため）。あわせて、修復は列の外の DO の操作（`(version_id, epoch)` の比較で守る）、修復の条件 3 はチャネルの ref、GitHub の promote は再試行のたびに先端の `as_of` を読み直す、ロールバックで取り消す待ちの release から theme-on-demand の run を除く、ロールバックの待ちは実測（`pages.yml` 中央値 5.7 分・p95 7.0 分）からの見込みにする、revert は悪い版そのものが変えたパスだけ、時計のずれの拒否は publish だけ、`regen-themes.yml` の候補の `computeThemeQualityCli` にも `--now`。
- 読んで見つけたこと: 重なった run の promote で別のテーマの `timestamp_not_future` が落ちうる（`as_of` の取り違え）、`_quality.json` の時刻が壁時計で作り直しが一致しない、regen の許可パスと候補が広く今も regen の promote が落ちうる、theme-feeds の manifest は古い checkout から作る、theme-on-demand・collect-weekly・conference-on-demand の `pages-release` の呼び出しに concurrency が無い。

### Fixed — quick の最初の arXiv が予約の枠を取り逃す（#776、Refs #742 #718）

- トピックの判定の埋め込み（bge-small q8、onnxruntime-node）を worker thread で動かす（`topicEmbeddingWorker.mjs`）。onnxruntime-node は呼んだスレッドで同期的に推論するため、main thread では埋め込みの間イベントループが止まり、予約した arXiv の枠のタイマーが猶予（1 s）を過ぎて 2 回取り逃していた（run 50531986921: Pacer の待ち 16,053 ms に対して最初のページまで 36,991 ms）。S2（猶予 300 ms）の枠も同じ理由で遅れうる。
- 数値は変わらない: バッチ（16 件）・モデル・オプションは main thread と同じ。実モデルで main thread と worker のベクトルが完全に一致（41 件・161 件、丸める前の値で一致）。worker が使えないときはそのバッチから main thread に戻る（時間だけが違い、数値は同じ）。Pacer の手順・間隔（#768/#770/#772）、Pacer の環境変数が無いときの動作は時間以外そのまま。
- テスト: 偽の Pacer と、スレッドを止める偽のモデルで再現（main thread では枠を取り逃し、worker では最初の arXiv の送信が Pacer の待ち＋1.5 s 以内）。worker の失敗時の切り替え、読めないモデルが従来どおり失敗する（項の規則に戻る）ことも固定。

### Docs — 段階 1: Pacer の受け入れの測り直し（#755、Refs #742）

- design 56 §4.1 に #768・#770 の後の測り直しの結果: (1) cold の background 2 本で run をまたぐ最小の間隔 S2 1,386 ms・arXiv 16,316 ms（合格）、(2) quick の DO の待ち ≤ 16.5 s・S2 の Pacer の待ちの差 +1.2 s で `PACER_S2_BACKGROUND_SHARE` は 4 のまま（最初の arXiv の 1 ページだけ client のイベントループの止まりで 37 s、条件つき合格）、(3) タイムアウト 0（合格）、(4) は Pacer を外す入力（#773）の後。

### Fixed — 段階 1: Pacer の守りの追補（#771、#770 のレビューの提案、Refs #769 #742）

- Pacer は止めたまま（`PACER_ENABLED` は戻さない。deploy もしない）。
- CX2: kill switch の後の今の pacer の送信は、送信中の全体の acquire と間隔を待った後にモードを確かめ直し、`own` でなくなっていれば（待つ間に global に戻った・closed になった）送らずに acquire のループに戻る（global のときに間隔を取らずに送ること、全体の acquire が続いて待ちが終わらないことがなくなった）。
- 401/403 の本文が JSON のオブジェクトでなければ `blocked in front of the Worker (not a Pacer answer)` と出す（token の違いとは言わない。終了コード 8 は同じ）。
- reserve は答えるが commit が失敗し続ける（closed → answered → closed の繰り返し）ときも、最初の失敗から台帳の答えた commit も使った枠も無いまま 10 分・失敗 3 回以上で終了コード 8。Pacer の 429（混雑）は数えも 0 に戻しもしない。
- design 56: 再び有効にする条件 (d) を「origin のすべてのブランチに `PACER_MAX_BACKOFF_MS = 15` が無い（`git grep` の走査が空）」に置き換え（消えた `feat/742-stage1-pacer-client` の記述を直した）。collect-weekly の終了コード 8 での途中までの package はオーナーの判断待ちとして記録（実装しない）。
- テスト: `pacerFollowups771.test.ts`（目的の 6 本は #771 の前の client で落ちる）。

### Fixed — 段階 1: Pacer を再び有効にする前の守り（#769、#768 の再レビューの続き、Refs #766 #742）

- Pacer は止めたまま（`PACER_ENABLED` は戻さない。deploy もしない）。
- run の中の全体 → 今の pacer（kill switch の 404）: 送信中の全体の acquire を資源ごとに数え、渡された枠を送れる最後の時刻（notBefore＋許容の遅れ、commit した枠は確保＋`sendWithinMs`）を覚え、今の pacer の最初の送信は送信中が 0 になってその時刻から 1 間隔後（b2。同時の呼び出しで B が 1250 ms に今の pacer で送り、A が 3000 ms に全体の枠で送ることがなくなった）。stats の行に `in_flight_waits`。
- 決まった設定の誤りで run を早く終える（終了コード 8 = `EXIT_PACER_FATAL`）: Pacer の 401/403 と 429 `client_outdated` はその場で、fail closed と Pacer でない 429 は 10 分（`PACER_UNANSWERED_MAX_MS`）答えが無ければ。`::error::` を 1 行（URL・token なし）出して終える。theme-on-demand は生成の step が失敗して何も公開せず、run は `failure` になり Worker の run-status が依頼を「失敗」と返す（40 分の timeout まで待たない）。regen-themes・conference-lineage-regen・collect-weekly の繰り返しは最初の 8 で止めて step を失敗にする。
- 古い client の締め出し: client は reserve・commit・cancel に `v: 2` を付け、DO は `v` の無い reserve に台帳に触る前に 429 `{error: "client_outdated", retryAfterMs: 600000}` を返す（何も保存しない）。PR2b 以後の client は 429 では Pacer を離れず送らないことを git の履歴で確かめ、re-run で戻りうる 2 つの版（#756・#768）をそのまま写したテストで、40 分送らず要求 ≤ 5 件を固定した。PR2（#751）の版だけは 15 分の 429 で今の pacer に戻るが、その版で Pacer を使った run は無い。
- design 56 §1.5・§4.1: 120 s ごとの確かめ直しは多重の守りにすぎないこと、再び有効にする条件に「#769 より前の run を re-run しない・古いブランチで dispatch しない・Worker の版が #769 より後・測定で `req_per_day_*` を読む（Workers Free の 1 日 10 万要求を `/api/themes` と共有）」を足した。
- テスト: `pacerInFlight769.test.ts`（その例と、本物の DO の規則で kill switch を 2 回切り替える 2 本 × 同時 3 呼び出しの sim。#769 の前の client では両方とも落ちる）、`pacerGuards769.test.ts`、`test/workflows/r769-pacer-fatal-exit.test.ts`、apps/api の parser・route（`Retry-After: 600`、何も保存しない）。

### Fixed — 段階 1: 全体 Pacer の livelock と fallback の間隔（#766、#768 のレビューの直し、Refs #742）

- 測定（#755）で 2 本の background の run が S2 を 1 件も送れずに 60 分の timeout になった原因を直した（Pacer は kill switch で止めたまま。この変更では戻さない）。background の枠の遅れは reserve＋commit の往復（≒280 ms）で必ず猶予 150 ms を超え、他の run の `background_busy` の 429 が「15 回で切る」の数え上げを戻していた。
- DO（`apps/api/src/lib/pacer.ts`、後方互換）: S2 の間隔 1250 → 1400 ms と最小の間隔 `PACER_MIN_GAP_MS`（S2 1100 ms・arXiv 15.5 s）。commit の 200 に `sendWithinMs`（確保の後に送ってよい時間）。確保されていない background の枠の後の予約は確保の分（S2 200 ms）か今から数え、他の background は確保まで `background_busy`。background は先に断られた run から順（`background_turn`）。reserve の任意の `span`（後ろに空きを持つ幅の広い枠）。
- client（`pacerClient.ts`）: S2 の猶予 300 ms（`intervalMs` − 最小の間隔で頭打ち）。commit した枠の遅れは commit を出す前から測る。429 は猶予外れを数えも戻しもしない。猶予外れが 15 回続いたら Pacer を切らずに幅の広い枠（span 2、4）。1 回の acquire で使えない枠が 50 回なら 5 s に 1 回の予約に絞る。届かない・5xx は 5 回まで試す。fallback は kill switch（404）なら今の pacer のまま、それ以外は S2 4.2 s・arXiv 165 s 以上あける（最後の送信から）。SIGINT/SIGTERM でも `global pacer stats:` の行を書く。
- #768 の Opus レビュー（FAIL）の直し: (L1) kill switch 以外の不調（届かない・5xx を 5 回試した後、401/403、約束を外れた返事）では **fail closed**（その資源に 1 件も送らず、45 s ごとに reserve を 1 回だけ試し、答えたら再開。#766 の S2 4.2 s・arXiv 165 s の保守的な fallback は削除）。(L2) span と猶予外れの数え上げを資源ごとに。(L3) arXiv は広げない（client は頼まず、DO も 1 に丸める）ので quick の arXiv の待ちは 1 間隔以内。(C5) kill switch（404）の run も 120 s ごとに確かめて全体の Pacer に戻り、切り替えの前後は run の中で 1 間隔あける（commit の素の 404 も kill switch）。S2 の最小の間隔 1300 ms・間隔 1600 ms（冷えた TLS の接続の分）。Pacer の JSON の無い 429 は 60 s 以上、続く 429 は 1 s 以上、commit の 429 は取り直し、使えない枠の絞りは 5→30 s。DO は順番待ちの k 番目に k 間隔分の `retryAfterMs`、満杯の待ち人の表は新しい run を入れない（先頭を捨てない）。stats の行に資源ごとの Worker の要求と 1 日の見込み・mode。sim に fail closed の 2 本、無作為の 5xx・時間切れ、DO の追い出し、background 4 本、kill switch の切り替えを足した。design 56 §1.5・§4.1 に証明と「再び有効にする条件」（Pacer の workflow の run が 0 件、Worker の版がマージより後）。
- `pacer-measure.yml`: build に 120 分の締め切りと cancel の信号の受け渡し、`timeout-minutes` 150、stderr を artifact に、stats の行を always の step で出す。
- テスト: 決定的なシミュレーション（`pacerSimulation766.test.ts`: 本物の client と DO の規則、往復 p50 140 ms・裾 300 ms。background 2 本＋quick 1 本で進み続けること、全 client の送信の間隔 ≥ 1100 ms（S2）・15.5 s（arXiv）、S2 に届く時刻の間隔 ≥ 1000 ms、quick の arXiv の待ち ≤ 1 間隔）、DO の `sendWithinMs`・`span`・確保待ち・順番、client の新しい規則、信号での stats の行、workflow。design 56 §1.5・§4.1 に記録し、受け入れ条件 (4) を「同じ日・同じキャッシュでの Pacer on/off の比較」に変えた。

### Fixed — 段階 2: PR4 で本番につなぐ前の egress の手直しと #763 の推奨（#758、Refs #718）

- 予約は 1 回だけ使える: Pacer の `commit` の 200 に `firstClaim` を足し、`consume: true`（egress だけが DO に直接送る）は予約ごとに初回だけ `firstClaim: true`。egress のフックは初回だけ送り、2 回目以降は 429 `already_used` で予約し直させる。`firstClaim` の無い古い Pacer には 503 で送らない。今の pipeline の client の `commit` は今までどおり冪等（2 回目も 200）で、公開の `/api/pacer/commit` は `consume` を渡さない。本番の Pacer への反映は次の Worker の deploy で（マージでは変わらない）。
- 本文の上限: `Content-Length` を先に見て 1 MiB 超は読まずに 413（数字でなければ 400）、本文はストリームを 1 MiB の上限つきで読み、超えた時点で止める。
- 鍵らしいクエリ（`api_key`・`token`・`client_secret`・`X-Amz-Signature` など）は黙って消さず 400 `egress_credential_param`（名前だけを返す）。S2 の `/graph/v1/paper/search/bulk` の `token`（ページ送り）だけは例外として通す。
- 鍵を付けた要求の 4xx/5xx の本文を 64 KiB まで読んで secret を伏せる（超えるもの・secret を含むバイナリは固定の JSON に）。捨てるヘッダーに `x-goog-*`・`x-amz-*`・`private-token`・`x-access-token`。
- オフライン再生（#763 の推奨）: capture でも埋め込みモデルが使えなければ snapshot を未完了にして exit 7（manifest に `model_unavailable`）。`.env` だけの `PAPERPILOT_*` もフラグに記録。snapshot に鍵の値が見つかったエラーに env の名前を出す。snapshot を上げる処理は `assertSnapshotComplete`（`complete: true`）を必ず通す（design 56 §4.1）。
- テスト: 予約の使い回し（本物の Pacer DO で 2 回目以降 429、client の commit と両立、古い Pacer は 503、公開の端点が `consume` を渡さない）、本文の上限（宣言の超過は読む前に、ストリームは上限＋1 チャンクで止まる）、クエリの拒否と S2 の例外（パスと名前の完全一致）、エラー本文の伏せ字、新しいヘッダー、再生の 4 項目。

### Added — 段階 2: Container の outbound intercept の handler（PR3、#758、Refs #718）

- `apps/api/src/egress/`: Container の外への通信を通す handler の純粋な関数（Worker への配線は PR4）。許可リスト（S2・OpenAlex・arxiv.org・export.arxiv.org・Crossref・DBLP SPARQL・HF Papers API・Groq・GitHub・Pacer の origin、ホストごとの method とパス）、`http:`・許可リスト外・`Host` の偽装（登録したホスト `registeredHost` との照合）・鍵を付けた要求の別ホストへの 3xx（`redirect: "manual"`）を拒む。
- 鍵は Worker の secret（`EGRESS_*`・`PACER_TOKEN`）からそのホストにだけ付け、Container が送った鍵らしいヘッダーとクエリはどのホストでも捨てる。OpenAlex は常に鍵を付ける。応答の `set-cookie` を落とし、secret を含む応答のヘッダーとログを伏せる。
- 全体 Pacer のフック: S2（鍵つき）と arXiv は予約 ID のヘッダーを今の Pacer の `commit` で確かめてから送る（早すぎ・横取り・期限切れは 429 で取り直し、Pacer が答えなければ 503）。
- テスト 98 件（受け入れ (5): 許可リスト外・`http:`・`Host` の偽装・鍵つきの別ホストへの 3xx がすべて拒まれ、鍵が他のホスト・応答・ログに出ない。Pacer は本物の Pacer DO で）。deploy・Cloudflare の資源は無し。design 56 §4.1 に記録。

### Changed — 段階 2: オフライン再生と Container の雛形の手直し（#758、Refs #718）

- 再生（`offlineReplay.ts`）: `finish()` の後も `fetch` を全部拒む（遅れた先読みが本物のネットワークに出ない。`releaseNetwork()` で戻す）。再生で埋め込みモデルが読めないときは規則だけに落ちず exit 7（`failClosedEmbedder`）。manifest に引数（パスを除く）・動きのフラグ（`PAPERPILOT_*` の鍵でないもの）・git SHA・記録の run の終了コードを残し、引数かフラグが違う再生は exit 2 で拒む（`PAPERPILOT_OFFLINE_ALLOW_MISMATCH=1` で警告だけ。git SHA の違いは警告だけ）。秘匿のクエリの名前を正規表現で判定。記録の終わりに snapshot の全部（展開した `bodies/`・`cache/` を含む）から鍵の値と URL で送った秘匿の値を探し、あれば snapshot を未完了にして exit 7。
- Container: `.dockerignore` と CI の秘密の検査に `.dev.vars*`・`.npmrc`・`*.pem`（と `*.key`・`*.p12`）。Dockerfile の `# syntax=` 行を削除。`packageManager` に `+sha512`。`container-image.yml` の paths に `pnpm-workspace.yaml`・`tsconfig.base.json`・`packages/core/**`・テーマの CLI。モデルの bake で 4 つのファイルの sha256 を固定値と照合。
- design 56 §4.1: 再生の決定性の穴（Retry-After の実時間の待ち、同じ要求の同時実行の順番）、PR3・PR4 への注意（`container.start` で entrypoint を上書きしない、R2 からの復元で `models/` を消さない）。
- テスト: 単体（拒み続ける fetch、モデルの失敗で exit 7、manifest の記録と拒否・警告、正規表現、`bodies/`・`cache/` の秘密の検査、sha256 の照合、workflow・Dockerfile の固定）と system test（記録の manifest、フラグの違う再生は exit 2 で要求 0 件）。

### Added — 段階 2 の準備: pipeline の Container の雛形（PR2、#758、Refs #718）

- `docker/pipeline/Dockerfile`: Node 22（`node:22-bookworm-slim` を digest で固定）・corepack の pnpm・`pnpm install --frozen-lockfile`（tsx で動かすので dev 依存も入れる）・テーマの CLI。q8 の埋め込みモデル（`TOPIC_EMBEDDING_MODEL`）を build 時に `data/state/lineage-cache/models` へ入れ、ダウンロードを止めた状態で読めることまで確かめる（`bakeTopicModelCli.ts`）。コードは root の持ち物のまま、`data/` だけを `node` ユーザーに渡して `USER node` で動く。秘密は ARG/ENV に無く、`.dockerignore` が `.env*` と `data/config` 以外のデータを外す（データとキャッシュは実行時に R2 から、design 56 §1.3）。entrypoint は Cloudflare が起動時に作る CA があれば `NODE_EXTRA_CA_CERTS` に指定する（§1.4）。
- `.github/workflows/container-image.yml`: image に触る PR（と手動）で GitHub の runner が build するだけ（push・registry へのログイン・secret なし、token は読み取りだけ）。段階 2 の受け入れ (4) として、image の環境・build の履歴・`/app` の `.env` に秘密が無いこと、非 root で動くこと、ネットワークなし（`--network none`）で CLI を読み込めて（`--theme` が無いので exit 2）モデルも読めることを確かめる。build の秒数と image の大きさをログに出す。ローカルでは docker build しない。

### Added — 段階 2 の準備: テーマの CLI のオフライン再生（PR1、#758、Refs #718）

- テーマの CLI（`lineage/theme/cli.ts`）に 2 つのモードを足した（`apps/pipeline/src/lineage/shared/offlineReplay.ts`）。`PAPERPILOT_OFFLINE_CAPTURE=<dir>` は普通の run のまま、開始時のキャッシュの写し（`models/` を除く）・受け取った HTTP の応答すべて（要求ごとに順番つき、失敗も）・run の時刻・鍵の有無（値は書かない）を snapshot に残す。`PAPERPILOT_OFFLINE_REPLAY=<dir>` はネットワークを使わず、S2・OpenAlex・arXiv HTML・Crossref・DBLP・GitHub・LLM の応答を snapshot からだけ返す。snapshot に無い要求は URL を名指しして **exit 7** で失敗する（呼び出し側が例外を握りつぶして代わりの道に進んでも失敗にする。`--result-json` も exit 7 / `error`）。キャッシュは snapshot の一時的な写しで動かし、リポジトリのキャッシュを読み書きしない。時刻は snapshot の時刻に固定、埋め込みのモデルは手元のファイルだけ（ダウンロードしない）、全体 Pacer は使わない、鍵は値の代わりに置き字（有無だけ再現）。
- 要求の照合は method・URL（`api_key`・`key`・`mailto` などの値を伏せる）・本文の sha256。ヘッダーは照合にも snapshot にも入れない（鍵が入らない）。応答のヘッダーは読むものだけ（`content-type`・`retry-after`・`location`・`x-ratelimit-*`）を残し、記録の run でも同じものだけを呼び出し側に渡す。
- 2 つの env が無ければ何もしない（`globalThis.fetch`・deps・終了コードは今と同じ。テストで固定）。テスト: 単体（照合と伏せ字、順番、記録した失敗、キャッシュの写し、鍵の値が残らない、snapshot に無い要求の失敗）と、本物の CLI での記録 → 再生の往復（system test。記録した run は普通の run と `generated_at` 以外同じ、再生は記録とバイト一致で要求 0 件、1 件消した snapshot は exit 7 で URL を名指し）。

### Fixed — 段階 1: Pacer client を有効にする前の最後の修正（PR2c、#742、Refs #718）

- background の `commit` の 200 が届いた後にも遅れを確かめる（「reserve を出してからの経過 − `waitMs`」≤ 猶予）。超えていたら送らず、確保した枠は「使った」ままにして（取り消さない）予約し直す（統計 `lateClaims`）。
- 猶予を外した取り直しに上限: 429 も横取りも無いまま続けて 15 回（`PACER_GRACE_MISS_LIMIT`）外したら「Pacer が遅い」として、届かないときと同じく run の残りを今の pacer だけで続ける（ログ 1 回、token は出さない）。429・横取り・too_early・期限切れ・送れた枠で数え直す。
- design 56 §1.5: `fetchRelated` と `fetchPaperByArxiv` は鍵なし（認証なしの共有枠、3.5 s 間隔）で鍵の合計に入らないと書き直した。鍵を使う CLI を手で動かすときは Pacer の env を渡すか、生成の workflow の外の時間に流す。
- 軽微: `withPacerGate` の待ちの差し引きを呼び出しごとに（同じ deps で待ちが重なっても 1 回分、`now` は戻らない。`pacerGatedMs()`）、種の検索で Pacer の待ちが再試行の予算を延ばしたときにログ、列で待つ間に取り消された demand への枠の引き渡しのテスト（gate の回数 = 送った数）。env が無いときの動きは変わらない（既存の同一性テストはそのまま通る）。

### Fixed — 段階 1: Pacer client を有効にする前に直すこと（PR2b、#742、Refs #718）

- 遅れを reserve の要求を出す前から測る（「経過時間 − `waitMs`」、返事の遅れも数える）。猶予は arXiv 1 s・S2 150 ms。Worker の Pacer の arXiv の間隔を 15 s → **16.5 s** に（16.5 − 1 ≥ Crawl-delay 15 s）。S2 は 1250 ms のまま（1250 − 150 ≥ 1 秒 1 回＋100 ms）。`apps/api/test/lib/pacer.test.ts` は等号の固定をやめ、「間隔 ≥ 上限＋猶予」を pipeline の定数から確かめる。
- 429 の待ちや取り直しの回数では Pacer を切らない（step の timeout まで待ち、5 分ごと・20 回ごとにログ）。切るのは届かない・時間切れ・5xx・404・401/403・約束を外れた返事だけ。
- 種の検索（`discoverSeeds` の `paper/search`・`paper/batch`）と collect-weekly の collector の S2（source・citation/author の signal）も `withPacerGate` で Pacer を通す。env が無ければ deps をそのまま渡す（動きは 1 バイトも変わらない。テストで固定）。collector の step に Pacer の 3 つの値（background）を足した。
- 軽微: Pacer の fetch は `redirect: "error"`、`waitMs` 0 の background の予約は commit しない、`ArxivPacer` は全体の枠を待つ間に来た demand にその枠を渡す。design 56 §1.5 に `arxiv` の資源は arxiv.org の HTML だけであることと、Pacer の外に残る S2 の呼び出しの一覧（手で動かす CLI は生成の時間を外して流す）を書いた。

### Fixed — Groq の内蔵 RPM を Free Plan の 10 RPM に下げた（#750）

- Groq の Free Plan は `openai/gpt-oss-120b`・`openai/gpt-oss-20b` とも 10 RPM / 100 RPD / 8K TPM / 200K TPD（https://console.groq.com/docs/rate-limits 、2026-12-19 確認）。`apps/pipeline/src/lineage/llm/groq.ts` の `MODEL_PACING` は 2 モデルとも 20 RPM のままだったので、10 RPM（呼び出しの間隔 6000 ms）に下げた。TPM は 6000 のまま（8K から変わらない。分類の質問は推論込みで最大 約 1.5K トークンなので、実際には TPM が先に効き 60 秒で約 4 回）。コメントに確認日と URL を入れ、30 RPM と書いていた箇所を直した。
- **本番への影響は 0**: 家系図の LLM は既定で off（`PAPERPILOT_LINEAGE_LLM` 未設定）。LLM を on にした run は、これまでは上限の 2 倍の速さで聞いて 429 が増えていたのが、既定のまま Free Plan に収まる。
- `PAPERPILOT_GROQ_RPM`（workflow のリポジトリ変数を含む）での上書きと、`MODEL_PACING` にないモデルの既定 25 RPM はそのまま。日次 100 回（RPD）は追わない（別 Issue）。
- テスト: 20 RPM を固定していた `groq.test.ts`・`providerFactory.test.ts`・`groqRpmContract720.test.ts` を更新し、20b の既定・25 RPM のフォールバック・「変数が未設定のまま 10 RPM のモックに 25 回呼んで 429 が 0」を追加（旧の `MODEL_PACING` では 7 件 RED）。
- 注釈だけの修正（動きは変わらない）: `providerFactory.ts`、`regen-themes.yml`・`theme-on-demand.yml` の `PAPERPILOT_GROQ_RPM` の注釈、`data/config/.env.example`、`data/config/config.yaml`、設計 41。CLAUDE.md の「2 つだけ 20」は保護ファイルのため未更新（10 が正しい。PR 本文に変更箇所）。

### Added — 段階 1: pipeline の全体 Pacer client（PR2、#742、Refs #718）

- `apps/pipeline/src/lineage/shared/pacerClient.ts`: S2 の pacer（`S2CitationSource`、#555）と arXiv の pacer（`ArxivPacer`、#605）が、run の中の間隔を守った後で Worker の Pacer に予約を取る。待ちは `waitMs`（DO の時計）で、手元の待ちが猶予（S2 250 ms・arXiv 2 s）を超えたら取り消して取り直す。background は予定時刻に `commit` で枠を確保し、200 のときだけ送る（409 preempted / too_early、404 なら取り直す）。quick は commit しない。429 は `retryAfterMs` / `Retry-After` だけ待つ。届かない・5xx・404（フラグ off）・401 のときはそのプロセスの残りを今の pacer だけで続ける（ログ 1 回）。HTTP のタイムアウトは待ちの後に始まる。
- 動くのは `PAPERPILOT_PACER_URL`（variable）と `PAPERPILOT_PACER_TOKEN`（secret）の両方があるときだけ。**未設定の今は 1 件も余分に送らず、動きは変わらない**（テストで固定）。レーンは `PAPERPILOT_PACER_LANE`（theme-on-demand の初回の生成だけ `quick`、ほかは background）、runId は `GITHUB_RUN_ID-GITHUB_RUN_ATTEMPT`。
- workflow: `theme-on-demand`（2 つの生成の step）・`regen-themes`・`conference-lineage-regen`・`collect-weekly`（会議の家系図の step）にだけ 3 つの値を渡す。variable・secret は未設定。
- Worker（PR1 のレビューの指摘）: 取り消しの墓標を資源ごとに 256 件まで、`lib/pacer.ts` の commit の説明を「background の確保」に。テスト: commit が次の予約を広げる、content-type 415、横取りと確保の競合。design 56 §1.5・§4.1 に約束と有効にする手順を書いた。

### Docs — CLAUDE.md / .env.example の残った食い違いを直した（#748）

- オーナー承認（2026-12-19）。README の検証（#743）と #731 のレビュー・#734 で残っていた CLAUDE.md の記述を、コード・本番・公開ページに合わせた: `GET /api/themes/status` は R2-47 で稼働済み（`request_id` が無い・不正なら 400、あれば対応する run を返す）で「固定 503 の休眠 endpoint」ではない、`POST /api/themes` の枠は IP ごと 5/時・全体 10/時・40/日（「100/日」ではない）、Groq の内蔵 RPM 20 は `openai/gpt-oss-120b` と `openai/gpt-oss-20b` の 2 つだけで、Free Plan の上限は 10 RPM / 100 RPD / 8K TPM / 200K TPD（2026-12-19 確認）、`OPENALEX_API_KEY` も可、テーマの家系図の CLI は `PAPERPILOT_CONTACT_EMAIL` を優先。`data/config/.env.example` に `PAPERPILOT_OPENALEX_API_KEY` を足し、`PAPERPILOT_OPENALEX_EMAIL` を「polite pool」から「Crossref・arXiv・DBLP の連絡先」に直し、Groq の上限の注釈を更新した。コード・設定の変更なし。

### Added — 段階 1: 全体 Pacer の Durable Object（PR1 #745、#742、Refs #718）

- `apps/api`（本番 Worker `paperpilot-themes`）に SQLite-backed の Durable Object `Pacer`（migration v2）と `POST /api/pacer/{reserve,cancel,commit}` を追加。予約制（接続を保持しない）で、`reserve` は `{reservationId, notBefore, waitMs, expiresAt}` を返すだけ。間隔は arXiv 15 s・S2 1250 ms（pipeline の定数と同じ値をテストで固定）。優先レーン（quick / background）、background の予約は資源ごとに 1 件まで、quick による未使用の background の予約の横取り、quick の間は arXiv の background を止め S2 は 4 回に 1 回まで（`PACER_S2_BACKGROUND_SHARE`、0 = 止める）、使われない予約は予定時刻＋5 s で期限切れ（送ったとみなし、間隔は縮まない）。
- 認証は `Authorization: Bearer` と Worker の secret `PACER_TOKEN`（定数時間の比較、未設定なら 503）。端点は `PACER_ENABLED == "1"` のときだけ有効で、既定は 404。**この変更で本番の動きは変わらない**（secret・フラグは未設定）。pipeline の client（PR2）と測定（PR3）は後で。
- migration v2 の後は、それより前の版へ `wrangler rollback` できない（Cloudflare の制約）。Pacer を止めるのはフラグで行う（runbook の ↩ Worker）。

### Security — vite を overrides で 7.3.8 に（Dependabot #56、critical、GHSA-p4f5-76q4-ffq7、#744）

- root `package.json` の `pnpm.overrides` の vite を `7.3.7` ちょうど → `7.3.8` ちょうどに上げ（選択子は `>=7.0.0 <8.0.0`）、`pnpm install` で lockfile を更新。vite は `vitest@4.1.12`（root の devDependencies）経由の推移的依存だけで、lockfile 上の 1 版が `7.3.7` → `7.3.8`（ネットワークに公開した開発サーバーの RCE、対象 `>=7.0.0 <7.3.8` の修正版。テスト実行時だけで本番バンドルには入らない）。lockfile の diff は vite と、それを peer に持つ vitest / @vitest/mocker の記述だけ。
- Dependabot のセキュリティ更新（run 50076431666）は `security_update_not_possible`（`latest-resolvable-version: 7.3.7`、`lowest-non-vulnerable-version: 7.3.8`）で失敗し続けていた。原因は #481 の override が 7.3.7 ちょうどに固定していたことで、vite は直接依存ではないので Dependabot には上げられる箇所が無い。手動で直した。
- 固定をやめて範囲（`>=7.3.8 <8`）にする案は試したが採用しなかった: pnpm 10.34.6 は範囲の override では lockfile の既存の解決（7.3.7）をそのまま残し、`pnpm update vite -r` でも動かず（unmet peer の警告だけ出る）、alert が閉じない。

### Fixed — 段階 0 の道具の ENOBUFS（#740）

- `stage0-probe.mjs` の `listRuns` が run の全フィールドを受け取り、gh の出力が 1 MiB を超えて止まっていた。jq で id・path・status だけに絞り、spawn の上限も 16 MiB にした（送信前の確認で止まったので外部への送信は 0）。

### Docs — README.md を現在の実態に合わせた（#743）

- オーナー依頼「Read Meを修正して下さいね」。#731 と同じ基準で、コード・workflow・`gh`・`curl` で確かめた事実に書き換えた: 構成（Cloudflare Pages `paperpilot` / Worker `paperpilot-themes`。design 56 の移行計画は段階 0 の道具までで本番はまだ GitHub Actions）、「今の状態と目標」（依頼から 5 分以内の公開が目標、直近の実測は 690 s で未達成）、Actions 表を 20 本すべてに（Worker の cron が dispatch する `alert`・`regen-retry`・`conference-watch`・`theme-feeds` を含む。`lighthouse` はゲート、`pages-release` は 3 段＋記録と data-only の `fast-publish`）、テーマの家系図は既定で LLM なし（`--llm-strict ambiguous` は効かない。`generateThemesManifestCli` は `--themes-dir` が必須。学会は `editionLineageCli`）、ビューアの表示ゲート（監査済み・未監査を出し blocked は出さない。16 テーマの内訳）、`--config` の既定値（`data/config/config.yaml`）、Pages のプロジェクト名・origin（確定済み）、secrets 表（登録は 3 つ＋environment の 2 つ。`/api/themes/status` は R2-47 で稼働、全体の上限は 10 件/時・40 件/日）、`data/state` の中身、ディレクトリ構成（`apps/s2-probe`、`docs/audit`・`docs/policy`）。コード・設定の変更なし。

### Fixed — S2 展開キャッシュに有効期限 30 日（#533）

- `s2expand_*`・`s2seedrefs_*`・`s2descsearch_*` の取得キャッシュに `saved_at`（epoch ms）を足し、30 日を過ぎた分は取り直す。版 `s2-expansion-cache-v1` は変えず、他のキャッシュのバイトも変わらない（`saved_at` は S2 展開の書き手だけが付ける）。
- `saved_at` の無い既存の分は、最初に読んだ時刻を書き戻してその回は再利用する（そこから 30 日）。全消しにしないので、全テーマが同時に冷えて S2 の 429 で不完全になる回を作らない。取り直しの失敗では古い分を上書きしない。
- `expansion sources:` の行に `expired=` と `legacy reused=` を追加。公開基準・関係の判定・`data/` は変えない。

### Docs — conference-lineage-regen は OpenAlex を呼ばない（#734）

- #731 の Opus レビューは「`conference-lineage-regen.yml` が OpenAlex をキーなしで呼んでいる」と指摘したが、実態は違った。実行する `editionLineageCli.ts` の通信先は Semantic Scholar（`S2CitationSource`）と arXiv HTML（`ArxivHtmlContextSource`）だけで、OpenAlex は呼ばない。`PAPERPILOT_OPENALEX_EMAIL` は arXiv の User-Agent の連絡先に使うだけ。そのためキーは渡さず、2 つの workflow（`conference-lineage-regen.yml` と `collect-weekly.yml` の再生成 step）に理由を書き、`generation-secrets.test.ts` に契約を足した: (a) 2 つの edition step はキーを持たない、(b) CLI とその依存 4 ファイルは OpenAlex のモジュールを import せず OpenAlex の識別子も持たない（静的なトリップワイヤ）。Edition パス全体の挙動は既存の system テスト（`conferenceEdition.system.test.ts`、本物の CLI を記録済みの応答で走らせ、全要求が S2 行きで未記録 0 件を確認する）が守る。CLI が OpenAlex を呼ぶようになったらどちらかが失敗し、両 step と `OPENALEX_CLIS` に足すよう示す。secret と workflow の動作は変えていない。

### Docs — CLAUDE.md の食い違いを直した（#730）

- オーナー承認（2026-12-14）。OpenAlex は polite pool でなく API キー（`PAPERPILOT_OPENALEX_API_KEY`、`Authorization: Bearer`）、workflow は 19 本 → 20 本（`stage0-s2-probe` を含む）、secrets 表を実際の登録（3 つ＋ environment の 2 つ、他は未登録の任意）に合わせた、`--llm-strict ambiguous` は既定の LLM なし（`PAPERPILOT_LINEAGE_LLM=off`）では効かない、Groq の内蔵 RPM は gpt-oss で 20（他 25、`PAPERPILOT_GROQ_RPM` で上書き）。コード・設定の変更なし。

### Fixed — theme-feeds の打ち切り（#728）

- #732 続き（ハードキャップ）: 予算は「テーマの開始」しか止めないので、30 分台に始まった遅い 1 テーマ（OpenAlex 最大 30 ページ × 90 秒、HF 最大 200 リクエスト）が 45 分の job timeout を超え、完了分を全部失う恐れがあった。`--budget-minutes` を 35 → 30 に下げ、CLI を GNU `timeout --signal=TERM --kill-after=30s 38m` で包み、rc 124 / 137 は exit 4 と同じ警告扱いにして manifest 更新・commit・release が走るようにした（完了テーマは atomic write でディスク上にある）。さらに、new-papers を試みた全テーマが失敗した場合（例: OpenAlex キー失効）は exit 1 で job を失敗させ watchdog に拾わせる（部分成功は従来どおり exit 4）。クレジット上限で飛ばしたテーマは「開始」と別にログに出す。
- `theme-feeds.yml` の `timeout-minutes` を 20 → 45 にした。12/14 の週次更新は OpenAlex の一時的な 504 で遅くなり、20 分で打ち切られて全テーマの新着が 12/07 のままになった（完了分も捨てられる）。
- #732: ジョブの timeout は全か無か（打ち切られると commit が走らず完了分も消える）ので、`themeFeedsCli.ts` に壁時計の予算 `--budget-minutes`（既定なし）を追加し、`theme-feeds.yml` は 35 を渡す。予算を過ぎたら新しいテーマを開始せず、完了分を書き出して既存の部分成功コード exit 4 で終わる（workflow は exit 4 を警告扱いのまま、manifest 更新・commit・release は走る）。テーマ順は `new-papers.json` の `generated_at` が古い順（なし = 最優先、同値は slug 順）にして、途中で止まる run が続いても同じ末尾が更新されないままにならないようにした。実行ごとに OpenAlex クレジットの使用量 / 残量 / 上限をログに出す。`--max-credits 200` は据え置き（見込みは #732）。

### Added — 段階 0: S2/arXiv/OpenAlex の送信元実験の道具（使い捨て、#724、Refs #718 #691 #570）

- design 56 §4.1 段階 0（design 55 §6）の実験を実施できる状態にした。**deploy・dispatch・secret 登録はしていない**（オーナーの承認と入力待ち）。
- `apps/s2-probe/`: 使い捨ての Worker `paperpilot-s2-probe`（Free、SQLite Durable Object、bearer の `PROBE_TOKEN`）。`POST /start?arm=C&kind=s2|arxiv|openalex` / `GET /results` / `POST /stop`。S2 は固定の 96 件を 1.25 秒に 1 要求・再試行なし・本文は読まずに cancel、status・`retry-after`・`x-ratelimit-*`・`cf-ray`・所要時間を DO の SQLite に記録。arXiv HTML は 16 秒間隔で 6 件、OpenAlex は singleton 36 件。1 つの DO で全 kind を直列化（同時開始は 409）。要求は index を先に進めてから送る（alarm が再配信されても二重送信しない）。本番の `apps/api` とは別で、pages / Worker の deploy workflow は触らない。
- `.github/workflows/stage0-s2-probe.yml`（腕 G、**使い捨て**）: `workflow_dispatch` のみ、`permissions: {}`（job は `contents: read`）、再試行なし、同じ 96 件を同じ間隔で。`workflow_dispatch` は default branch に要るのでマージが必要。実験後に削除する（#724 のチェックリスト）。
- `apps/s2-probe/scripts/stage0-probe.mjs`: G→C→G→C→G→C（2 分ブロック・間 3 分）を重ならないように回し、ブロックごとの 429 率・初回の 429 までの要求数・応答時間の中央値の表と JSON を出す。本番の S2/arXiv を使う run が動いていれば開始しない。
- テスト 27 件（DO のスケジュール: 間隔・再試行なし・96 件で停止・重なり拒否・早い alarm・二重送信なし、要約と判定、直列実行、腕 G、workflow 契約）。`apps/pipeline/test/workflows/helpers.ts` の workflow 一覧に 1 行追加。パッケージの script は `test:probe`（`test` にすると `pnpm -r test` を数える pages-release の no-skip gate が変わり本番の release に触れるため）で、`tests.yml` に専用 step を 1 つ足した（実験後に一緒に削除）。
- 手順（deploy・secret・撤去）は `apps/s2-probe/README.md`。
### Docs — Cloudflare への移行計画（design 56、#718）

- オーナー判断（2026-12-13: 速さ＝新しい分野を 5 分以内に公開、運用を Cloudflare の 1 か所に）を受けて、移行計画を `docs/design/56-cloudflare-migration-plan.md` に書いた（計画のみ。コード・本番・設定は変えていない）。前の調査は design 55（PR #692）。
- 構成: 受付は今の Worker、段取りは Workflows、生成と検査は Containers で今の CLI をそのまま（埋め込みも今の q8 ONNX）、データとキャッシュは R2、送信の間隔は Durable Object の全体 pacer、定期実行は Cron Triggers。画面は今の Pages（URL そのまま）。GitHub にはコードと PR の CI が残る。
- 公開の定義の推奨: 同じ品質ゲートを通った版を先に bot が git に commit し、その後で R2 の指し先を切り替える（commit-then-flip）。ロールバックは指し先を戻すだけ。
- 速さ: Knowledge Distillation の初回の実測 690 s（run 48398184430）→ GitHub のまま最適化（data-only の promote 105 s＋fast-publish 53 s、run 48401211951）で約 450 s／付属ファイルを公開の後へ回して約 390 s → Cloudflare で約 200〜305 s。Cloudflare に移って縮むのは約 100〜190 s で、移行の主な理由は運用の一本化。arXiv の 15 s 間隔と S2 の 429 は Cloudflare でも直らない。
- Opus のレビューを反映: 全体 pacer は予約制＋優先レーン（新しい分野を裏の rebuild より先に）、PUB-70 の web build と `@reads-built-site` のテストは黙って外さず D-56-13 で決める、公開後の失敗は D2 のまま警告だけ（自動ロールバックは D-56-14）、段階 4・5 の書き手 2 つは git からの取り込みと自動修復で揃える、ビルド時にデータを読むページのため `pages.yml` を残す（D-56-5 ★b）、中身は sha256 名で不変・指し先だけ短い寿命のキャッシュ、段階 2 は凍結したキャッシュからのオフライン再生のバイト一致、Containers の HTTPS の一時 CA と鍵を付ける handler の検査、App の権限（D-56-15）、`_routes.json` と Function のヘッダー、ログ・裏の rebuild を含む費用。
- 段階 0〜6（計 約 30〜45 PR 日）、月額 約 $6〜8（上限まで使って約 $36、Workflow の再試行は含まない）。決めることは D-56-1〜16。
- オーナー決定（2026-12-13「Cloudflare に移動で」）: 移行する、★ をすべて採用。文書の状態と §7 の表に記録した。 ただし D-56-8（S2 への上限の相談）は「しない」（オーナー判断 2026-12-13）。S2 の 429 は全体 Pacer・R2 のキャッシュ・要求の数を減らす・D-56-7 の arXiv の枠だけで扱い、S2 への相談に頼る記述（§0 の見込み、§3 の p90、止める規則、段階 0、オーナーがすること）を直した。
- Opus の再レビューを反映: D-56-15 の ★ だった push ruleset の「Restrict file paths」は、GitHub 公式で Team プランの private・internal リポジトリだけと分かり、public の個人リポジトリでは使えない。★ を「GitHub App の書き込み先をデータ用の別リポジトリにし、本リポジトリへは写しのワークフローが data のパスだけを写す」に変えた（防止になる。新しい public リポジトリを作るので段階 3 の前にオーナーが再確認。それまでは毎日の検査でリスクを受け入れる）。App には `workflows` 権限を付けない。ほかに、background の予約を quick が横取りできる（待ち ≤ 15 s）、S2 の background の割合は段階 1 で測って決める、無いパスでの指し先の取り直しに歯止め（短い negative cache と回数の上限）、取り込みの検査は Publisher が起動する Container で流す、上限時の費用は再試行を含まないことと再試行込みの幅、「要確認」の前提（コードの配備で known-good を記録）を §0 にも書いた。
- Opus の 3 回目のレビュー（D-56-15 ★c の写し）を反映: develop が数分遅れる間に、取り込みが develop の木全体から版を作ると公開したばかりの分野が消え、写しが共有ファイル（manifest・`_quality.json`・品質表・`data/state/**`）の GitHub 側の変更を上書きしうる。取り込みは差分だけを R2 のいまの版に当てて集計のファイルを作り直し（代わり: 写しの遅れが 0 になるまで待つ）、写しは変わったファイルだけを compare-and-swap で写す（窓は段階 4・5 だけ）と決め、★c の短所と段階 3 の受け入れ試験に加えた。`GITHUB_TOKEN` の push は他のワークフローを起こさない（GitHub 公式）ので、写しの後の `data-audit`・`pages.yml` は写しが dispatch する（§2.2 の誤りを直した）。写しの入力の正規表現と `env:` 渡し、固定の URL、通常のファイルだけ・許可したパスだけ、sha256 はコピーの完全性しか示さないこと、ロールバックの revert はデータ用リポジトリに入り develop へは写しで数分後に届くこと、毎日の検査で写しの commit のパス・`Mirrored-From` の trailer・バイトの一致を見ることを書いた。S2 の要求の数を減らす効果は未測定（段階 1〜2 で測る）、push ruleset は Enterprise Cloud でも使えることも追記。
- Opus の 4 回目のレビュー（★c の写しを段階 4・5 の書き手 2 つの期間に動かすと、取り込みと写しが互いを待つ・compare-and-swap の基準が動き続ける・同じテーマの衝突に出口が無い・`data/state` が取り込みの外）を受け、規則を足さずに簡単にした: D-56-15 を時期で分け、**段階 3〜5 は b**（GitHub App を本リポジトリに入れる、contents:write だけで `workflows` 権限なし、Publisher は develop に直接 commit、毎日の検査。`apps/**`・`packages/**` を書けるリスクはこの期間だけ受け入れる）、**段階 5 の後**に Publisher がただ 1 つの書き手になってから **データ用の別リポジトリ＋`data-mirror.yml`（c）**に移る（写しは取り込みも compare-and-swap も要らない。入力の検査・固定の URL・通常のファイルだけ・正規化した許可のパスだけ・全部か無しか・sha256 はコピーの完全性だけ・`data-audit`/`pages.yml` の明示の dispatch・`Mirrored-From` の毎日の検査は残す）。c のオーナー確認は「段階 6 の前」に移した。§2.4 は元の形（取り込み端点＋10 分ごとの確認、Publisher は develop に直接 commit）に戻し、取り込む差分（前回からの Publisher でない commit が触った R2 で配るパス、`--no-renames`、削除は明示、集計のファイルは外して T の `data/config` と T の committer の時刻の `as_of` で作り直す）、同じテーマの衝突（Publisher の版が勝ち、GitHub 側の変更は Publisher の作り直しとして 1 日 1 回まで入れ直し、知らせる。取り込み全体は止めない）、`data/state`（GitHub の書き手が残る間は Publisher の 1 日 1 回の commit を止め、段階 5 の終わりに R2 に無いキーだけ足す）を決めた。§0・§1・§2.2・§2.5・§4（段階 3・5・6）・§5.4・§5.5・§6.1・§6.2・§7（D-56-6・15・16）・§8・§9 を合わせた。
- Opus の 5 回目のレビューまで、§2.4 に取り込みの手順を書き足すたびに新しい不具合が出たため、design 56 を**オーナーが決めるための全体計画**に戻した: §2.4 は不変条件と要件 I1〜I12 だけにし、取り込みの手順は段階 3 の成果物 **design 57**（段階 3 の前に書き、Opus のレビューを通す）に回した。要件には、止まらないこと（deadlock・livelock 無し）、commit が終わらなくならないこと（差分が空なら `cursor` だけ進める・`cursor` は Publisher 自身の commit・`as_of` は Publisher の commit で変わらない入力から決め committer の時刻を使わない・`as_of` ≥ すべての `generated_at`）、公開と commit の前に毎回同じ列で取り込み R2 で配るパスが 1 つでも動けばやり直すこと、同じテーマの衝突が終わること（Publisher が勝つ・1 日 1 回の入れ直し・知らせる）、テーマに帰せないゲートの落ち（`cursor` を止め、知らせる。公開を止めるか古い設定で続けるかは design 57）、使う `data/config`、削除と rename、`pages-release` の列が Pages のロールバックを待たせないこと、`data/state` のキャッシュ（`lineage-cache/`）と状態（`seen_ids*.json`・`conference-watch/`・`run_history.jsonl`・`identity-coverage-v1.json`・`hf-papers/`、仕事ごとに引き渡し・戻す）の分け方、1 日 1 回の `data/state` の commit を GitHub の書き手のフラグに結ぶことを入れた。
- 事実の誤りを直した: 今の `as_of` は `PROMOTE_AS_OF`（凍結した時刻）か promote を動かした時刻（`promote.ts` 303 行目）から決まる。`pages-release.yml` の列（`paperpilot-pages-production`、`queue: max`）は FIFO で何もまとめず、stale の検査は validate と build の後。`tests.yml` は develop への push のたびに走る（paths の絞り無し）。App のトークンの push は push のワークフローを起こす。D-56-15 の b の期間は早くても 2〜3 か月で、オーナーが c を確認しなければ期限なしであること、その間 Publisher の commit で Pages のロールバックが待たされうることを §0・§6.1・D-56-15 の行に書いた。段階 3 は design 57 を含めて 9〜13 PR 日、計 約 32〜46 PR 日。§9 に design 57 で決めることを足した。

### Changed — テーマ生成の workflow が Groq の pacing（PAPERPILOT_GROQ_RPM）を渡せるようにする（#720）

- `regen-themes.yml` の「Regenerate requested themes」と `theme-on-demand.yml` の「Generate theme lineage」「Generate expanded theme lineage (upgrade run)」の `env:` に `PAPERPILOT_GROQ_RPM: ${{ vars.PAPERPILOT_GROQ_RPM }}` を足した。`providerFactory.ts` は前からこの env を読んでいたが、workflow は渡していなかった（gpt-oss 系の既定は 20 RPM。12/14 から無料枠が 10 RPM に下がるという第三者報告があっても、pacing を合わせる手段がなかった。公式の一覧は 12/13 時点で 30 RPM のまま）。
- **既定は変わらない。** YAML に数値を書かず、リポジトリ変数が未設定なら空文字が渡り、コード側のモデル既定（gpt-oss-120b / 20b は 20 RPM・6000 TPM、ほかは 25 RPM）がそのまま効く。値は `env:` 経由だけ（`run:` に展開しない）。数値でない値は無視されて既定に戻る（既存の動作）。変数に値を入れる（例: 10）ことはリポジトリ設定の変更なので、この PR ではしていない。
- 契約テスト 11 件（workflow 6・provider 5。API 呼び出し 0）。`i720-groq-rpm-pacing.test.ts`: 3 step が同じ式（数値の既定なし）で渡す、theme CLI を起動する step の集合と変数を持つ step の集合が一致、LLM スイッチ（`PAPERPILOT_LINEAGE_LLM`）を持つ step はすべて変数も持つ、`run:` に展開しない。`groqRpmContract720.test.ts`（`buildProvider` → 本物の `requestWithRetry` → モックの無料枠）: 未設定（空文字）で gpt-oss-120b は 20 RPM のまま（3000 ms）、`10` なら 10 RPM のモックに 25 回呼んで 429 が 0・窓内最大 10 回（既定のままでは同じモックで 429 が出る）、日次上限（RPD）の 429 で遮断器が閉じたあとは要求も pacing 待ちも増えず `deriveRelation` がヒューリスティックの辺（`year_cite`・論文固有の rationale）を返す、Groq → Gemini の代替連鎖では閉じた Groq の分を Gemini が引き受け Gemini の日次上限のあとはヒューリスティック。
- 調査で見つけた既知の穴（この PR では直していない）: 拡張 run の step は LLM の鍵を渡していないので、`PAPERPILOT_LINEAGE_LLM=on` のとき拡張 run だけ exit 3 になる → #722。

### Changed — 家系図: 基礎文献リスト由来の extends を「基礎文献として引用（手法の発展かは未確認）」と別表示する（#715、表示のみ・web。Opus レビュー改訂を含む）

- 基礎文献許可リスト由来の `extends`（`provenance.classification.method = foundational_allowlist`。引用文の証拠がなく、参考文献リストだけで確認した関係）を、**未監査コレクションで**「拡張（候補）」ではなく **「基礎文献として引用（手法の発展かは未確認）」** と表示し、細く・薄く・短い破線（緑・「2 3」・butt キャップ）で描く。表示のみ変更で、公開データ・パイプライン・監査フィクスチャは変わらない（データ上の relation は `extends` のまま）。
- **監査済みコレクションは豁免（Opus レビュー改訂）**: 監査済み tier は既に全ての強い関係を人が correct と判定済み（`buildLineageQuality` は誤った強い関係で fail する）なので、ヘッジは `isFoundationalCite(e) && !audited` のときだけ適用する。監査済みは改訂前の表示（plain「拡張」、根拠パネルは「人が確認済み」注記。判定方法欄は引き続き「基礎文献リスト」）を維持する。当初の「オーナー承認（12/11）が監査済みテーマのヘッジ表示まで含んでいた」という主張は撤回する（承認は未監査の別表示に対するもの）。実測: Vision Transformer（監査済み）の 2 本は「拡張」のまま。
- 実測: 公開 16 テーマ中 4 テーマの 23 本 — Knowledge Distillation 11（全て Hinton 2015 → X）、Diffusion Models 7（DDPM → X）、State Space Models 3（Mamba → X）、Vision Transformer 2（監査済み・豁免）。会議版系譜は 0 本。
- 強い関係の UI カウント/サマリから除外（**未監査のみ**）: テーマ見出しの「判定できたのは n 件だけ」注記（KD は 14 → 3。監査済みは基礎文献由来も強い関係に数える）、2 論文経路の「強い関係 X 本」（基礎文献由来は「基礎文献として引用 Z 本」と別掲・経路コストは参照と同じ 2 本分）、土台/発展リストは第 3 の分類（muted 表示・強い関係の間接辿りには使わない）。
- **本流（主経路）の重みは後継並み 2.5（Opus レビュー改訂）**: 参照並み（1）だと KD の本流が Hinton → A Gift from KD → Born Again → … の背骨から外れるため、2.5（confirmed extends 3 より下・参照 1 より上）にして背骨を回復。Diffusion / SSM / ViT の本流は不変（実測・fixture テストで固定）。この重みは tier に依存しない（経路コストの heuristic）。
- **関係フィルタチップのサブカウント（未監査のみ）**: 基礎文献由来辺があるとき extends チップに「拡張（候補） 12（うち基礎文献として引用 11）」と内訳を表示（title 属性にも。375px で折り返し確認済み）。relation 別件数（フィルタ意味論）は維持。監査済みはサブカウントなし。
- **根拠文言の上書き（未監査のみ）**: tooltip・aria-label・根拠パネル・関係一覧・タイムラインで、基礎文献由来辺の rationale を「「X」は分野の基礎文献「Y」を引用しています（参考文献リストで確認）。手法を発展させたかは確かめていません。」（X=引用する側 dst・Y=引用される側 src）に置き換え、規則の過剰主張（「…拡張関係で残している」）を出さない。
- 表示面: 辺 tooltip・aria-label・根拠パネル（見出しと注記）・テーマ/会議の関係一覧・会議グラフ tooltip・**CSV export の relation_ja（export-visible。未監査はヘッジラベル・監査済みは plain「拡張」）**・誤り報告 Issue 本文・凡例（該当テーマにだけ「緑の短い破線」の行・butt キャップで破線を視認可能に）・**年×被引用タイムライン（Opus レビュー defect 修正: `edgeRelationLabelJa` と hedged stroke を使用）**・**カタログ「系譜での位置」の内訳と `theme-position.ts` の strongDerivative（潜在過剰主張の修正）**。日本語の平易な文言で内部用語は出さない。how-it-works ページは不変。
- テスト: `apps/web/test/lineage/foundational-cite-display.test.tsx` 44 件（ヘルパー・線 style・破線・本流重み 2.5・KD 実データ fixture・diffusion/SSM/ViT 不変・土台/発展 kind・経路コスト/strongCount・根拠パネル（未監査/監査済み豁免）・関係一覧・凡例 butt キャップ・LineageTree 描画/aria/チップサブカウント・ThemeTimeline・PaperNeighborsPanel 経路サマリ・ThemesClient/PublicationNotice 配線・カタログ系譜位置・CSV・誤り報告）。詳細は設計 41 R2-81。
- **表示面の体系監査（Opus 再レビュー 2 回目の指摘「見落とした面」への対応）**: `apps/web` で relation を読む全ファイルを洗い出して分類し（PR #716 本文に表）、残っていた過剰主張を修正: (1) **novelty モード**（並べ方「新しさの種類」）のカード色と並び順が、未監査の基礎文献由来を「漸進的」に数えていた → 数えない（`computeModeData` / `layoutChronological` に `audited` を渡す。KD は該当 11 本の引用先のうち 10 本が中立に、1 本は対立が残り破壊的に。監査済み ViT は不変）。並べ方の説明にも「基礎文献として引用の線は数えません」を追記（未監査かつ該当辺があるときだけ）。(2) **2 論文経路の各段**: 基礎文献由来の段は「次の論文がこの論文を基にした」ではなく「次の論文がこの論文を引用」と表示。(3) **会議版グラフ**: 線の上の文字「拡張」を「引用」に、線を細く・薄く・短い破線に、凡例に基礎文献の行（該当辺があるときだけ）、関係一覧のバッジを破線枠の控えめな表示に（会議版の該当辺は現在 0 本。防御的な配線とテスト）。(4) カタログ「系譜での位置」のコンポーネント側の `&& !audited` ガードをテストで固定。
- **再発防止の契約テスト** `apps/web/test/lineage/foundational-surface-contract.test.ts`: relation の意味を読むファイル（`"extends"` 文字列・関係ラベル表・強い関係の集合・関係色の表・本流の重み）を全て列挙し、新しいファイルが現れたら fail する。表示/集計する面は `lib/lineage/foundational.ts` の import を必須にする。
- テスト追加: `apps/web/test/lineage/foundational-surfaces-r716.test.tsx` 17 件（novelty 色・並び順・KD/ViT fixture・経路の文言・会議グラフ/凡例/関係一覧・カタログのガード・novelty の説明文）。

### Fixed — 作り直しの再試行（regen-retry）を Worker の cron から毎日起動する（#711）

- `regen-retry.yml` の GitHub `schedule:`（`17 9 * * *`）は開始が 6〜17 時間遅れ、1 日は実行されなかった。`schedule:` を外して `workflow_dispatch` だけにし、本番 Worker の既存の Cron Trigger（毎日 00:30 UTC）が曜日の条件なしで毎日 dispatch する（live のときだけ。失敗は見張りの問題 `dispatch:regen-retry`）。Cron Trigger は増やしていない（`wrangler.jsonc` 変更なし）。
- 時刻は Gemini 無料枠のリセット（07:00/08:00 UTC）より前になる。LLM なしの既定では pending は空で run は何もしない。LLM 有効時の再試行は 5 回の上限と見張りで人に渡る。マージ = Worker のデプロイ。
- レビューフォローアップ（#714 の軽微指摘・動作不変）: `scheduled.ts` のコメントの Gemini リセット時刻を workflow ヘッダと同じ「midnight Pacific = 07:00/08:00 UTC」（DST 依存）に揃えた（コメント行のみ・ランタイムコードの diff 0）。`r2-6-regen-reliability.test.ts` のソースピンは空白正規化で書式非依存にした（トークン・順序・live ゲート・毎日 dispatch の固定は不変。無害な引数の折り返しで旧ピンが RED → 新ピン GREEN、live ゲート削除／毎日 dispatch 削除の mutation でそれぞれ RED を確認）。残る軽微 3 件は #711 に既知挙動として記録。

### Fixed — 強い関係: 学習スケジュール・ハイパーパラメータの違いを述べた文を contrasts にしない（#710）

- 設定の名詞（schedule / learning rate / hyperparameter / batch size / training setup など）が主語の「… differs from X」や、「unlike X, where optimal performance is achieved at α = 1」のようにハイパーパラメータの最適値の違いを述べる文は、手法の名詞（method / approach / loss / architecture など）が無ければ強い関係（contrasts）でなく普通の比較にする（`classify/apiRelations.ts` の `SETTING_SUBJECT_CONTRAST`・`HYPERPARAM_OPTIMUM_CONTRAST`、設計 41 R2-73d）。強い関係を弱める方向だけで、新しく強くなる組は無い。
- 公開中の全系譜の強い関係 149 本の再生で変わるのは Knowledge Distillation の 2 本だけ（Born Again ← Sequence-Level KD、RLD ← DKD）。監査済み 4 テーマ（24 本）は不変。強い関係の金データに 3 本を足し（id 119〜121）、精度 66/71 = 0.930、正しい強い関係の損失 0。テスト `settingSubjectContrastR710.test.ts`。公開データは作り直していない。
- Opus レビューを受けて規則を狭めた: temperature / weight decay / warm-up を設定の名詞から外し（KD・最適化器ではそれ自体が手法）、設計の修飾語（learnable / adaptive / dynamic / curriculum / instance-wise / predicted / proposed / our new）や最適化器・スケジュール設計の手がかり（optimizer / decouple / propose / adapt* / anneal* / restart*）があれば当てず、手法の名詞に model（teacher / student model を除く）/ network / strategy / scheme / design / paradigm を足した。レビューの誤検出例 7 文・修飾 3 語・新しい名詞を strong のまま固定（テスト 43 件）。再生と金データの結果は狭める前と同じ。id 119・120 による金データの改善は循環的で、独立な証拠は 118 本不変と id 121 のみ。
- 2 回目の Opus レビューを受けて「teacher/student model」を手法の名詞から外すのは「for the/our/a/each teacher|student model」の句のときだけにした（「our student model is trained …」などの手法の対比は strong のまま）。

### Fixed — 家系図: 短い題名の preprint / 学会版を安定 ID と著者の錨でまとめる（#706、R2-80）

- Knowledge Distillation の "Deep Mutual Learning"（2017 arXiv / 2018 CVPR）が 2 ノードで公開されていた。3 語の題名は題名索引（4 語未満は `null`）にもコロン付き版違い索引にも入らず、比較されなかった。新規則 `short-title-anchored-v1`: 正規化題名の完全一致（2 語以上の短い題名）は候補を選ぶためだけで、統合の判断は版違い規則と共通の錨（年差 1 以内・第一著者一致＋姓集合の包含 2 名以上・arXiv id がちょうど片方・異なる会議 DOI 2 つは拒否・曖昧なら統合しない）。`resolveWithRule` のみ（title → versioned → short）。`meta.version_merges` に規則名付きで記録。
- 古典候補の経路（`addInfluentialClassics`）の別レコード判定も `resolveWithRule` に替え、ログに規則名を出す（候補は捨てられるだけで `version_merges` には載せない）。既存の `versioned-title-v1` もこの経路で効くようになる。
- 合成再現テスト 20 件（`shortTitleDedup706.test.ts`。辺の集約: 統合側 ID の辺 0・重複なし・隣接は和集合。規則横断の fail closed: versioned が曖昧なグループは short でも統合しない）。修正なしで 6 件 RED。公開 16 テーマのオフライン走査: 新規則の候補は KD の DML 1 組だけ、audited 4 テーマは新規マージ 0。公開データは変わらない（KD の作り直しは縮小ゲート 75→74 のため `allow_shrink` のユーザー判断待ち）。詳細は設計 41 R2-80。

### Changed — 見張り: 追従 run（arxiv-rebuild / expand）の失敗を低優先の別枠で通知・R2-49 の expand dispatch に目印（#704、#702/#703 の続き。#705 レビュー対応を含む）

- #703 の Opus 再レビューの指摘（MEDIUM 1・LOW 3）への対応。**MEDIUM**: 打ち切り後の裏再実行（run 名 `… / arxiv-rebuild-<id>`）が失敗しても、見張りはマーカー skip で飛ばし post-publish-alert も拾わないため、誰にも知らされなかった（公開中の初回の結果は残るが、取れなかった arXiv 本文由来の線は手で作り直すまで戻らない）。Worker watchdog（`apps/api/src/watchdog/checks.ts`）は、過去 24 時間に失敗で終わったマーカー付き run を**訪問者フローの alert とは別の低優先問題**（key `followup:theme-on-demand.yml:<run id>`、メッセージ先頭「【低優先】」。通知経路は他の問題と同じ watchdog issue/email 経路で、低優先と明示）として報告するようになった。公開ガードの想定内の拒否（exit 6）は対象外: runs API に終了コードは無いので、generate job の check-run annotation に拒否メッセージ（`refusing to replace the`）があるかで判定する。runner の「Process completed with exit code 6.」annotation も第二シグナルとして受け付ける（exit 6 は CLI の `EXIT_REGRESSION_REFUSED` 専用。#705）。失敗した job が generate 以外なら annotation は読まずに報告（#705）。PAT は設定 repo の check-runs URL の正確な形 `https://api.github.com/repos/<owner>/<repo>/check-runs/<数字 id>`（https・host は api.github.com 完全一致・query/fragment/userinfo 無し・pathname は数字 id で終わる・owner/repo は正規表現エスケープ。#705 再レビュー）にしか送らず、それ以外の `check_run_url` は読めないものとして扱う（多層防御、#705）。job/annotation を読めないときは原因未確認として報告する近似（読み取り失敗で黙らない）。24 時間の窓は完了 run の `updated_at`（完了時刻の近似）で測る。**追従問題はコアの resolved/fingerprint 判定に参加しない（#705）**: 初出の 1 回だけ通知（訪問者問題が併存・不変なら追従のみを通知し、訪問者問題を再送しない）、同じ間は沈黙。コア alert が開いている間は窓から外れたら黙って消える（偽の resolved で issue を閉じない）。**追従だけの通知が issue を開いた場合（コア alert 無し・`alerted_fingerprint` が空）は、通知済みの追従がすべて 24 時間の窓から外れたとき `resolved` を 1 回だけ dispatch してその issue を閉じる（#705 再レビュー MEDIUM: 従来の silent age-out では issue が永遠に残った）。閉じるコメントの文言は「低優先の問題は 24 時間を過ぎたため対象外にしました」（通知期間の終了であって、問題の修正を主張しない）。通知済みの追従が 1 つでも窓内に残っていれば沈黙。** 7 日ごとの再通知はコア問題のみ（追従だけの通知は `alerted_at` を進めない）。訪問者 run の alert（最新の実行が失敗）は不変。
- **LOW（マーカー）**: R2-49 の拡張 dispatch（`upgrade` job の `expand=true` アーム、従来 run 名 `… / manual`）に `request_id=expand-<元 run id>` を付与。run 名 `… / expand-<id>` で裏再実行と同じく識別でき、既存の `REQUEST_ID_RE`（theme-on-demand / pages-release の `^[A-Za-z0-9._:-]{1,128}$`）に適合。Worker の訪問者 request id（`theme-<uuid>`）とは衝突しないので run-status の照合は不変。watchdog は最新 visitor run の選択で `/ expand-` も `/ arxiv-rebuild-` と同様に skip し、失敗は同じ別枠報告に含める。
- **LOW（テスト）**: 直近 10 件（`per_page=10`）がすべてマーカー付きのとき、訪問者 run は窓の外で見えないので訪問者フローの検査は黙る挙動をテストで固定（失敗したマーカー付き run は別枠で報告される）。ほかに 24 時間窓・exit 6 の annotation 除外（runner の exit-code-6 第二シグナル含む）・原因未確認報告・generate 以外の job 失敗（annotation 取得 skip）・cancelled・PAT の check-runs URL 正確な形の限定（他 repo/他ホスト/?/#/userinfo/host suffix/path suffix は取得しない・owner/repo エスケープ）・初出 1 回通知/沈黙/age-out は issue を 1 回だけ閉じる（resolved once・文言は期間終了）・コア alert が開いている間の silent age-out・コア回復＋新追従の同一 tick → 次 tick resolved・追従だけの通知は 7 日リマインダーを進めない・訪問者問題との併存（#705、#705 再レビュー）を `apps/api/test/watchdog/scheduled.test.ts` が固定。契約 `apps/pipeline/test/workflows/r704-followup-failure-report.test.ts` が拒否シグナルと publishGuard の全拒否メッセージの一致・CLI の `::error::` 配線・両マーカーと run 名の整合・exit 6 の第二シグナルと専用性（generate job の自前スクリプトに exit 6 が無いことを含む。#705 再レビュー）を、`r2-49-quick-then-upgrade.test.ts` が expand マーカーを、`apps/api/test/lib/run-match.test.ts` がマーカー run は訪問者 id に一致しないことを固定。
- **LOW（文書）**: 設計 54 §3.10.7 の「depth-2 expand ではない」を「通常は再依頼と同じ depth 1（`--match-published` は run 内の拡張があり得る）」に直し、「公開時と同じパラメータ（seed は実行時に探し直す）」と書いた。同節の陳腐化したテスト件数は CI（tests.yml）への参照に置き換え。
- 挙動の変更は Worker の見張りと workflow の dispatch 目印だけ。生成・公開ガード・訪問者の依頼フロー・daily/hourly cap は不変。

### Changed — 家系図のカードと線を、枠の幅と最初の拡大率が決まってから 1 回だけ描く（#521）

- これまでは窓の幅から推した仮の幅で全カードを並べ、測った枠の幅で同じ長いタスクの中に並べ直していた。枠（svg の大きさ・年の帯）は最初の commit で描き、カードと線は幅と拡大率が決まってから `startTransition` で描く（`LineageTree.tsx`）。枠が測れないときは仮の幅で描く。`?q=` と `?node=` のスクロールはカードが出てからで、`?node=` が最後になる順は変えない。
- 11/19 のローカル測定（CPU 4 倍）: NeRF 1280px 読み込みの最大の長いタスク 264→138 ms、NeRF 412px の合計 325→226 ms。`r521-perf-initial-mount.test.tsx`（カードの挿入は各 1 回・挿入後の移動 0、スクロールの順、幅 0 のとき）は修正前の LineageTree で失敗する。

### Changed — 版番号の正規表現を、題名の最初の語が要旨に無いときは作らない（#521）

- `abstractContradictsTitle` は題名ごとに Unicode 正規表現を作っており、テーマのページの読み込みで目立っていた。ASCII の最初の語が小文字化した要旨に含まれなければ正規表現は一致し得ないので作らない（非 ASCII の語は従来どおり正規表現）。判定は変わらない: 公開中の系譜 26 本の 2,801 組と、題名に版番号を付けた合成 3,705 組（真 1,102 件）で旧実装と一致。11/21 のローカル測定（NeRF 412px、CPU 4 倍、10 回ずつ）で読み込みの長いタスクの合計の中央値 245.5→222.5 ms。

### Docs — G1（初回の arXiv HTML 取得枠）の質をオフラインで測定（#605、#570、D6）

- 設計 54 に §3.10 を足した。ネットワークを使わず、キャッシュ（`arxiv_html_contexts.json`・`s2_references.json`）と公開中 15 テーマの `lineage.json`・強い辺の正解集（118 本）だけで、初回 quick の arXiv HTML 取得枠を 0/5/8/10/17/40 ページに振った時の質の損失を測った。コードの挙動は変えない（実装は D6 の判断後、別 PR）。
- arXiv HTML に依存する公開強い辺は 15 テーマで 25 本（extends 16・contrasts 9）。うち 17 本が `citation.function` つき（NeRF 15・prompt-tuning 1・state-space-models 1）。NeRF が 15 本を占め、他の 14 テーマは合計 10 本。冷えた初回の需要（S2 に使える引用文が無いペアの引用元ページ）を BFS 順で再生し、枠ぶんの先頭だけ取得して残りを S2 のみの結果に落とした。
- 枠 10 で失う強い辺は 25 本中 16 本（残る 9）。内訳は NeRF 12 本（6 本は枠 40 の冷えた初回でも失い、6 本が枠 10 で増える）＋他の 4 テーマ（CoT・LoRA・RAG・SSM の contrasts 各 1 本）。**典型分野（非 NeRF 14 テーマ）の損失は 4 本だけ**。落ちた辺は baseline_only / citation_heuristic に下がるだけでノードは消えず、影響ノード 21・失う `citation.function` 13（NeRF 12・SSM 1）。arXiv lane は ≤ 150 s（2.5 分）で 5 分目標の半分、40 比で 1 run 最大 450 s 短縮。
- 強い辺の正解集 118 本中 112 本が公開辺と一致し、そのラベルは correct 81・wrong 14・rule_based 9・unclear 8。正解 81 本のうち 12 本（14.8%）が arXiv HTML 由来（残り 69 本は S2。HTML 由来 12 本には会議 lineage の neurips-2025 の 1 本を含む）。G1 に効くテーマだけでは正解 47 本中 11 本（23.4%）。arXiv HTML は検証済み正しい強い辺の少数の根拠源。
- **★ 推奨: 取得枠 10 ページ（`PAPERPILOT_ARXIV_HTML_MAX_FETCHES=10`）は、その slug の公開 lineage が無い（本当に新しい分野の）初回だけ。公開済みテーマの再依頼（quick ステップの `--match-published`）・regen・監査済み 4 テーマ（flash-attention・graph-neural-network・mixture-of-experts・vision-transformer）は 40 のまま。** 監査は `input_sha256` に縛られ、強い辺が変わるとバイトが変わり publish guard が拒否するため。8 ページ（§3.2 の当初案 17→8）でも典型分野の損失は同じ 4 本で、NeRF が 1 本多く落ち 30 s/run 多く縮む。
- 落ちた辺は自動では戻らない: upgrade run が出るのは quick の結果が depth 1 かつ（ノード < 30 または 辺 < 5）のときだけ（公開中 15 テーマ中 12 テーマはノード 30 以上）、`regen-themes.yml` に定期実行は無く、#527 の予約は前回の強い辺を支えたページしか守らない。多くの新しい分野では手動の regen まで残る。受け入れるか、quick の arXiv 取得が枠で打ち切られたときだけ裏で枠 40 の upgrade / regen を出すかを D6a としてオーナー判断に残した。

### Changed — 新しい分野の初回生成は arXiv HTML 取得枠 min(10, 変数)、打ち切られたら公開後に同一スコープ・枠 40 の裏再実行（#702、#605 D6★・D6a=b、オーナー承認 2026-12-09）

- §3.10 のオフライン実測を持って D6（★）と D6a（b）を実装した。**本当に新しい分野（その slug の公開 lineage `data/published/themes/<slug>/lineage.json` が無い）の初回 quick generate だけ** arXiv HTML 取得枠を min(10, `vars.PAPERPILOT_ARXIV_HTML_MAX_FETCHES`) ページにする（既定 10、arXiv lane ≤ 150 s。**運用者が変数を 10 未満に下げると新規の枠も下がる**。非数値の変数は 40 にフォールバック）。`theme-on-demand.yml` の quick generate の前に「Resolve arXiv HTML fetch budget」ステップを置き、slugCli で slug を出して公開 lineage の有無で `PAPERPILOT_ARXIV_HTML_MAX_FETCHES` を min(10, 変数)（新規）か `vars || 40`（公開済み）かに決める。公開済みテーマの再依頼（`--match-published`、監査済み 4 テーマ flash-attention / graph-neural-network / mixture-of-experts / vision-transformer を含む）・expand（upgrade）run・`regen-themes.yml` は **40 のまま**。監査済み成果物のバイトは変えない。
- D6a=(b): その capped run の arXiv 需要が枠で打ち切られた（`budgetSkips > 0`）ことを、CLI が `--result-json` に `arxiv_html_truncated`（+ `arxiv_html_fetches` / `arxiv_html_budget_skips`）として出す。シグナルは runner-temp の結果 JSON にだけ置き、公開 `lineage.json` には一切足さない（監査バイト不変）。freeze ステップが capped かつ quick のときだけシグナルを読んで `arxiv_rebuild` 出力を出す。公開（release）成功後の `upgrade` job は dispatch を 2 つのアームに分け、R2-49 の upgrade 条件（depth 1 かつ疎）は従来の `expand=true` のまま、**`arxiv_rebuild` が真で upgrade が不要なときだけ `expand=false` の同一スコープ再実行**を dispatch する。再実行は quick generate（`--match-published`）を通り、公開直後の lineage が存在するので budget ステップが capped=false → 枠 40 を解決し、公開時と同じパラメータで rebuild する（seed は実行時に探し直す。通常は再依頼と同じ depth 1、`--match-published` は run 内の拡張があり得る。#704 で文言修正）。落ちた HTML 由来の辺は温かいキャッシュ（quick で取れたページはキャッシュヒット）の上で枠 40 が埋める。publish guard / full validation / #699 の freeze 検査（status ok + fresh generated_at）はそのまま両 run に効く。
- **マーカーと watchdog**: 裏再実行には `request_id=arxiv-rebuild-<元 run id>` を付け、run 名（`theme-on-demand: <theme> / arxiv-rebuild-<id>`）で識別できる。既存の request_id 検証（theme-on-demand / pages-release の `^[A-Za-z0-9._:-]{1,128}$`）に適合し、Worker の訪問者 request id（`theme-<uuid>`）とは衝突しない（run-status の照合に影響しない）。Worker watchdog（`apps/api/src/watchdog/checks.ts`）は theme-on-demand.yml だけ `per_page=10` で読み、`display_title` にマーカー（`/ arxiv-rebuild-`）を含まない最新 run を「最新の実行」として選ぶ。裏再実行の失敗（exit 4/6・timeout）は訪問者フローの破損として誤検知されず、訪問者 run が失敗していればその run id で従来どおり alert する。他の workflow は `per_page=1` のまま。
- **ループしない・daily cap を消費しない**: 裏再実行は公開ファイルが存在するので capped=false → `arxiv_rebuild=false` で再 dispatch しない（freeze の `EXPAND != true` ゲートもそのまま残り、枠 40 で打ち切られても再 dispatch しない）。両アームとも Worker の依頼ルート（`quota.consume`）を通らない GITHUB_TOKEN の内部 dispatch なので、訪問者の daily/hourly request cap は消費しない。theme-on-demand に concurrency group は無く、promoter の CAS が並行を捌く（R2-49 を継承）。
- テスト: 契約 `apps/pipeline/test/workflows/r702-g1-new-field-arxiv-budget.test.ts`（budget の min 規則・quick/expand/regen の枠・2 アームの dispatch 条件とマーカー・arxiv_rebuild・upgrade の OR 条件・ループ無し・#699 凍結検査の維持・実 bash/node スクリプトの挙動・**freeze ステップ全体の EXPAND×CAPPED×truncated 組み合わせ挙動**）と単体 `apps/pipeline/test/lineage/theme/arxivTruncation702.test.ts`（result JSON のシグナル: off / 非打ち切り / 打ち切り / auto-expand 試行間の集約、実 build の `onStats` 配線と枠 1 で `budgetSkips > 0`）。`r2-49-quick-then-upgrade.test.ts` は R2-49 アーム（upgrade のときだけ expand=true）を固定。Worker watchdog の `apps/api/test/watchdog/scheduled.test.ts` がマーカー skip を固定。

### Fixed — 依頼生成: CLI が新しい lineage.json を書いていなくても緑になる問題を、結果 JSON と generated_at の検証で防ぐ（#697、#687/#688 の follow-up）

- run 47642802294（Semantic Segmentation）は `generate` が緑なのに `lineage.json` が書かれず、古い公開ファイルが候補として打包・公開された。#688 で CLI がイベントループ枯渇時に exit 2 で失敗するガードを入れたが、ワークフローの「Freeze candidate metadata」は `test -f lineage.json` しか見ておらず、`PAPERPILOT_PACKAGE_INCLUDE_UNCHANGED=1` が unchanged な古いファイルも打包するため、なお「CLI が本当に新しいファイルを書いたか」の確認が要った。
- `theme-on-demand.yml` の quick / expanded 両 generate ステップに `--result-json` を渡し、各ステップの開始時刻（epoch ms）を記録。凍結前に結果 JSON が `status=ok`（`exit_code=0`）かつ `meta.generated_at` が generate 開始より新しいことを要求し、満たねば `::error::` で失敗して古い lineage を打包しない。グラフ内容が公開ファイルと同一の正当な再依頼でも `generated_at` は新しく刻まれるため成功する（バイト比較はしない）。data-only ファストパス（#603）はそのまま。
- `regen-themes.yml` は exit 0 のテーマでも結果 JSON が `ok` のときだけ「regenerated」と数える（結果が無い・ok でなければ失敗扱い）。CLI の `guardDrainedEventLoop` がループ枯渇・rejection 時に `status=error` の結果 JSON を書くようになり、`regenPendingCli` が drained run を記録できる（従来はファイルが無く記録されなかった）。rejection パスは `exc.stack` を stderr に出す。
- S2 先読みの sleep ref に 2x429 プローブテストを追加（#688 の「常に unref」ミュータントを殺す）。歩く側がすでに待っている（urgent）ジョブが 2 回目の 429 バックオフに入るとき、その sleep は unref されてはならない（後から `.ref()` で救済されない）。契約テストは `apps/pipeline/test/workflows/r697-generate-result-check.test.ts`。

### Fixed — 「利用」の規則（`uses_resource`）の辺の説明文から利用の断定を外す（#684）

- 精度が低い（R2-78b、0.67〜0.68）`uses_resource` の辺の説明文を「「B」は「A」のデータ・コード等を利用している」から「「B」(年) は 「A」(年) を引用している（利用かは未確認）」に変えた。関係・confidence・強い関係の判定は変わらない。公開データは作り直さず、次にテーマ・学会の家系図を作る・作り直すときから新しい文になる。

### Changed — theme-feeds の 1 テーマの取得上限を 20 → 30 ページに（#694）

- 12/7 の実行で vision-transformer が `pages=20 (truncated)`（4,000 件）となり、新着を取りこぼした（他の 14 テーマは切れていない）。run 全体は calls=145 / 200 で余裕があるため、`--max-pages 30` に上げ、run 全体の上限 `--max-credits 200` は据え置く。見込みは約 155 calls、増える費用は 1 回あたり約 $0.001。効果は次の週次実行で確かめる。

### Docs — Cloudflare だけの構成に移るかの調査（#691、design 55）

- オーナーの図（Astro・Hono・Queues・D1・Vectorize・Workers AI・R2）を、5 分公開・品質・費用・保守・S2 の 429 の観点で 3 案（今のまま＋調整 / 生成だけ Cloudflare Containers のハイブリッド / 全面移行）に分けて比べた。新しい分野の律速は arXiv HTML の 15 s 間隔と S2 の 429（run 47628731415 で生成 450 s のうち大半）で、実行場所を移しても変わらない。Cloudflare で減らせるのは Actions の固定費のうち約 110〜150 s。全面移行は勧めず、まず G1・S2 の相談と、S2 の 429 が送信元で変わるかの小さな実験（手順のみ）を勧める。R2 の PDF 保存と Workers AI の LLM は今の規則とぶつかる。本番・公開データはこの変更では変わらない。

### Added — 家系図の線に「引用の働き」を精度の段階つきで描き分ける（#679、#592、R2-79）

- 辺の `citation.function` を、R2-78b の層の表（`packages/core/src/citation-function/tiers.ts`、画面の層）で描き分ける。どの面も Web の `citationFunctionDisplay(edge.citation)` ひとつを通す。「概説で紹介」は青緑の点々の線、「比較の対象（推定）」は紫の長い破線で描き、「手法を発展」・「違いを指摘」は今の拡張・対比の線のまま名前を出す。言及・設定の踏襲（書くが描かない）、利用・S2 の result（書かない）、引用文のないものは、今の灰色の「引用」のまま。
- 線のツールチップ・根拠パネル・線の読み上げ名に働きの名前を出し、「この図の読み方」にはそのテーマにある描く働きをすべて並べる凡例（色と模様を言う読み上げ名つきの見本）を足した。色だけでなく線の模様でも区別する。読者向けに小数は出さず、推定の働きだけ「おおむね 4 本に 3 本が正しい」と言う。
- 上向き・横向きの線（#461 の破線）に働きの模様が重なるときは、模様を交互にして両方の手がかりを残す。`--rel-compares` を背景に 4.0:1 に濃くした（以前は 2.9:1）。
- 表示だけの変更: 関係・強い関係の数・配置・並び順・検索・CSV/BibTeX の書き出しは変わらない。`citation` のないテーマは今とまったく同じに描く（変更前のコードで記録したスナップショットで確認）。Web の `parseArtifact` は `citation` を閉じた enum で検証して通し、不正なものは捨てる。Semantic Segmentation では引用の線 35 本（概説 7・比較 28）が描き分けられる。

### Added — 分野に影響の大きい論文を引用数の上限で取りこぼさない（#674、R2-77）

- 依頼生成の Semantic Segmentation に FCN・DeepLab 系・SegNet が無かった原因は、BFS の引用数の上限（種の最大引用数 × 2）だった。種が 2018 年以降で最大 3,797 引用のため上限は 7,594 で、系譜 34 本のうち 11〜28 本が参照する古典がすべて落ちていた（ログには出ない）。
- 上限で落ちた論文のうち、系譜の 5 本以上（かつ 25% 以上）が参照し、データセット論文でなく、今のトピックゲートを同じ規則で通るものだけを「分野の古典」として足し、参照している各ノードから辺を張る。ゲートの規則・しきい値は変えない。ログは `topic gate: admitted influential classic <id> (refs from lineage=N)`、`PAPERPILOT_INFLUENTIAL_CLASSICS=off` で止まる。
- 公開中 15 テーマのオフライン再生: Semantic Segmentation に 6 本（FCN、DeepLab v2・v3・v3+、SegNet、Dilated Convolutions）、ほかの 14 テーマ（監査済み 4 テーマを含む）は 0 本。公開データはこの変更では作り直していない。PSPNet・U-Net・DANet はゲートで、DeepLab v1 は R2-35 の規則で落ちるため、この変更では入らない（設計 41 R2-77 に原因の表）。
- 足した古典を引用側として交差パスをもう一度回し、古典どうし（FCN → DeepLab v3・v3+ など）と古典 → 古い系譜ノードの辺も張る。古典が入らないときは成果物も通信も変わらない。COCO・PASCAL VOC・ILSVRC などの題名にデータセットの語が無いデータセット論文も外す。しきい値の 1 本手前の候補と、参照リストが読めず数が不完全なときをログに出す。
- 参照の上限 100 を掛けた再生でも結果は同じ（SS 6 本、他 0 本）。SS の新しい辺は 146 件（系譜 → 古典 103、古典の参照 43、うち古典どうし 14）、lineage.json は生 246 → 453 KB、gzip 36 → 59 KB の見積もり（設計 41 R2-77 追補）。
- 2 回目のレビュー: データセット論文の判定を R2-76 の `datasetPaperReason` にそろえ（#683、局所の一覧は削除、`looksLikeDataset` は残す）、古典を引用側とする交差パスでは arXiv HTML を読まない（冷えた初回を短く保つ。古典自身の参照の辺は「引用のみ」になりやすい）、しきい値は R2-76 で外れるデータセット論文のノードを除いて数える。ログに arXiv HTML の取得数を足し、参照リストの取得数は近似（`~`）と明記。再生の結果は同じ（SS 6 本、他 0 本）。
- #676（S2 参考文献リストの先読み）との合流: 古典を引用側とする 2 回目の交差パスも先読みが開いている間に回し（古典の S2 参考文献リストは入った時点で先読みに積み、系譜 → 古典のペアの arXiv の待ちの間に取れる）、先読みは両方のパスの後に `finally` で閉じる。先読みが切れている・閉じているときは積まれず、歩く側が自分で引く。先読みなし・あり・閉じた後で辺・キャッシュ・統計・警告が一致することを偽の時計で確かめた（`influentialClassicsReadAhead.test.ts`）。

### Changed — 引用の働き（citation.function）の精度を上げる：誤りの型ごとにラベルを外し、精度の低い働きは書かない（#681、#673、#592）

- 引用文 1 文から見える誤りの型ごとに、弱い働きのラベルを**外す**規則を足した（別の働きへの付け替えはしない）。比較（compares）: 「state of the art」だけの文、他者が示した比較の紹介。設定にならう（follows_setup）: 設定の語がない「手法の採用」、instead of、他者のやり方の紹介。利用（uses_resource）: 「使えなかった」などの否定、「X に似ている（X も使う）」、we compare。言及（mentions）: 利用・違い・比較を述べる文。S2 の result: 結果の語がない文。
- 正解ラベル集（201 本）での精度（再生できる辺／全体の見積もり）: compares 0.696 → 0.762／0.800、follows_setup 0.565 → 0.765／0.818、mentions 0.567 → 0.739／0.810、uses_resource 0.556 → 0.682／0.667、s2_result 0.25 → 3/4。規則は同じ標本を見て書いたので甘めの数字（設計 41 R2-78b）。
- 働きごとの表示の層（show / hedged / hide、数字と日付付き）を `packages/core/src/citation-function/tiers.ts` に置いた。パイプラインは hide の働き（uses_resource・s2_result）を公開データに書かない（`cited_only` は事実なので書く）。Web の `citationFunctionDisplay` も同じ表を読む（今は画面は変わらない）。
- 書くこと（`write`、測った層に従う）と画面の層（`tier`）を分けた。新しい標本（規則を見ていない辺、判定者 1 人）で compares 10/12 = 0.83、mentions 7/12 = 0.58、follows_setup 4/4（少なすぎる）。mentions と follows_setup は書き続けるが、画面では今の「引用」のまま（`displayOverride`、理由付き）。画面で働きを描くのは surveyed・builds_on・contrasts（そのまま）と compares（破線・「推定」）だけ。
- 関係・confidence・根拠文・provenance・強い関係は変わらない（公開中 16 テーマの規則の辺 2,082 本を再生し、`citation` 以外が一致）。公開データはこの変更では書き換えない。

### Docs — 新しい分野の初回の生成 508 s の時間割と、結果を変えない短縮案（#667、#570）

- 設計 54 に §3.9 を足した。サイトから依頼した「Semantic Segmentation」（run 47628731415、依頼から公開まで約 657 s）の generate 508 s を段ごとに分け（seed 1 s・topic gate の準備 6 s・祖先の段 約 53 s・子孫の段 約 152 s・cross-node 231 s・仕上げ 7 s・付属ファイル 27 s）、arXiv の 15 s 間隔（必要な 17 ページで 240 s）・S2 の 429 の sleep（give-up 1 件の 79 s を含め約 140〜170 s）・OpenAlex・計算に分けた。
- S2 の参考文献リストと arXiv HTML はペアごとに直列に待つこと（08:37:48 → 08:40:04 の 136 s は子孫の段の S2 の 12 回の 429 の give-up などで arXiv の列が空いていた）、S2 の呼び出し元は 1 本の pacer にそろっていて 429 は S2 側の負荷制限であることをコードとログで確かめた。
- cross-node の arXiv の需要はログの `(demand)` の行で 12 件（08:40:19〜08:43:55、15 s 間隔なら 180 s、超えた隙間 3 か所で計 51 s）。初版の「13 件」は誤り（08:40:04 の 2105.00097 は子孫の段の需要）。
- 短縮案を順位づけた: S2 参考文献リストの先読み（#669、PR #676、約 −40〜−60 s、結果は同じ）、先読みしたリストから要る arXiv ページを先に取る（約 −60〜−100 s、次の段）、429 の再試行の上限（D5）と初回の arXiv 枠（D6）は品質に触れるので判断待ち。#676 のレビューの修正（使われなかった先読みの `wasted_requests`・`read_ahead_429`、窓の見積もりの限界、中断、give-up の答えを捨てる案を採らなかった測定）を §3.9.5 に書いた。

### Changed — S2 の参考文献リストを先読みし、arXiv の 15 s 待ちの間に S2 の要求を進める（#669、#570）

- 新しい分野の初回生成（run 47628731415、generate 508 s）では、BFS と cross-node がペアごとに S2 の参考文献リスト（429 で 1→8 s の backoff）と arXiv HTML（15 s 間隔）を直列に待ち、arXiv の列が 172 s 空いていた（設計 54 §3.9）。これから引く引用元（seed、各 seed の子、cross-node のノード）のリストを、歩く側が arXiv の pacer を待つ間と自分の backoff の sleep の間だけ、同じ 1 本の S2 の列で先に取って預かる（`S2CitationSource.startReadAhead`・`readAhead`、`s2Lane.ts`）。
- 窓は見積もり: 先読みは窓の終わりの 2 s 前までに送れる時だけ送るが、S2 の応答がそれより遅い時や歩く側が窓より早く戻った時は、歩く側の次の要求が先読みの 1 送信分（応答と 1.25 s の間隔）待つことがある。arXiv の窓は、そのページの seed の先読みがまだ始まっていない時だけ知らせる（始まっていれば歩く側は pacer ではなくその応答を待つので、窓を大きく見積もりすぎる）。
- 結果は同じ: 預かった答えの統計・429 の記録・breaker・警告・memo・キャッシュの書き込みは、歩く側がそのリストを引く時点で今と同じ順に適用する。ids か題名が違う記録や breaker が開いている時は捨てて歩く側が自分で送る。使われなかった先読み（捨てた・閉じた時に未使用・breaker や close で再試行の途中で止めた）は、キャッシュに書かず送った要求を `wasted_requests` に、その 429 を `read_ahead_429` に数える（`s2 read-ahead:` 行と `s2 429 telemetry:` 行の末尾）ので、ネットワークの要求は先読み無しの分＋`wasted_requests`、S2 の 429 は `429`＋`read_ahead_429` ちょうど。先読みの時間は `s2 time:` の他の欄に入れず `read_ahead_s` に出す。close の後に backoff の sleep 中の先読みはその場で止まる（自前の unref したタイマーを消す）。S2 の送信は 1 本の lane で、間隔 1.25 s 以上・同時 1 本のまま。
- `PAPERPILOT_S2_READAHEAD=off` で止められる。偽の時計の証明（`s2ReadAhead669.test.ts`）: 13 種の応答と breaker が開く 2 通りの世界 × 8 通りの先読みで結果・キャッシュのバイト・全統計・警告が一致、build 全体で `lineage.json`・キャッシュ・警告がバイト一致して早く終わる。再試行の途中で止めた先読み（5 送信 → `wasted_requests=5`・`read_ahead_429=5`）、連続 give-up 中と自分の give-up が未消費の間は始めない 2 つの守り、close で backoff のタイマーが消えることもテストした。見積もりは新しい分野の初回で約 −40〜−60 s。

### Changed — 生成ステップの時間の内訳をログに出す（#668、#570）

- generate のログに、S2 の待ちの内訳（`s2 time: requests=… pace_wait_s=… backoff_429_s=… backoff_other_s=… http_s=…`）、arXiv HTML の需要側の待ち（`arxiv html time: requests=… demand_blocked_s=… demand_pacer_wait_s=… http_s=…`）、BFS の祖先の段・子孫の段・cross-node の終わりの区切り（`phase: <段> done (nodes=… edges=…); s2 requests=… 429=…; arxiv fetches=…`）を 1 行ずつ出す。新しい分野の初回（run 47628731415）では S2 の 429 の sleep と arXiv の 15 s 待ちの分け方がログから読めず、時間割が推定になっていた。
- ログだけの変更で、`lineage.json`・キャッシュ・判定に使う数は変わらない（時間は `stats` の外に置き、#605 の先読みの同一性の比較にも入らない）。仮想の時計で各合計と行の形を確かめるテストを足した。

### Added — 引用の働き（citation.function）の正解ラベル集と働きごとの精度（#673、#592）

- 公開中の 4 テーマ（citation 付き）から、引用文のある辺を働きごとに最大 30 本（少ない働きは全部）、計 201 本を決まった順で選び、引用文と題名を読んで正しい・誤り・不明を付けた（`apps/pipeline/test/lineage/theme/fixtures/citation-function-gold-v1.json`）。判定基準は設計 41 R2-78。
- 精度（不明は正しくない側）: 概説で紹介（surveyed）30/30 = 1.00、手法を発展（builds_on）19/20 = 0.95、違いを指摘（contrasts）14/15 = 0.93、比較（compares）20/30 = 0.67、設定にならう（follows_setup）18/30 = 0.60、言及（mentions）17/30 = 0.57、利用（uses_resource）16/30 = 0.53、S2 の result 4/16 = 0.25。推奨: 0.85 以上の 3 つは出す、compares は控えめ（破線・「推定」）、他は出さない（今の「引用」のまま）。
- テスト `citationFunctionGold.test.ts` が、この件数と、引用文を build と同じ規則の道で再生したときの働きと精度を固定する。規則を変えて判定済みの辺の働きが動くと失敗する。表示・公開データ・関係・強い関係の数は変わらない。

### Changed — dataset/benchmark 論文を家系図から外す（#671、R2-76）

- 生成の中で、公開の前に、題名・要旨がデータセット・ベンチマークの論文だと言っていて手法の論文ではないノード（OpenAlex の type=dataset、定番のデータセット論文の一覧、「The X Dataset」「Name: A … Benchmark for …」「Name: Benchmarking …」の形の題名、名前のついたデータセットだけを出す要旨）を辺ごと外す。ログは `topic gate: excluded dataset/benchmark paper <id> (<理由>)`、meta に `excluded_dataset_papers`。seed は外さない。`PAPERPILOT_EXCLUDE_DATASET_PAPERS=off` で止める。
- 公開中の 15 テーマ・741 ノードの再生で外れるのは 4 テーマ 12 本（Semantic Segmentation 5: ADE20K・SYNTHIA・COCO-Stuff・Playing for Data・PASCAL-Context、RAG 4、RLHF 2、NeRF 1）。監査済み 4 テーマは 0 本。強い関係の数・公開の段はどのテーマも変わらない。
- 不完全ビルドの守り（exit 4）は、意図して外したノード・その辺・それにしかつながっていなかったノードを「失われた」と数えず、理由に内訳を書く（#568 と同じ扱い）。データセット論文の無いビルドの出力はバイト単位で同じ。公開データはこのマージでは変わらない。
- 手法の論文は外さない（#672 のレビュー）: 題名がデータセットの隣に手法を出すもの（「A Dataset and Method」「A Benchmark and Framework」「Foundation Dataset and Model」「Benchmarking and Improving …」）、節の頭の動名詞がデータセットを目的語にとるもの（「Augmenting … Datasets」「Vectorizing Datasets to …」）、要旨が自分のモデル・枠組み・手法を出すものは残す。要旨だけの判定は切れていない完全な文だけを読む。type=dataset だけで外したノードも exit 4 で失われたと数えない。会議カタログで規則に当たる題名は 1,355 → 1,158 本、無作為 40 本の読みで 40/40 がデータセット・ベンチマークの論文。公開 15 テーマで外れる 12 本は変わらない。
- 作り直しの後、外れた 12 本のノード id への直リンク（`?paper=<id>` の permalink）は「見つからない」になる（Semantic Segmentation の W2507296351・W2431874326・W2561196672・W2487365028・W2125215748、RAG の W4391376072・W4403560390・W4403753183・W4417097190、RLHF の W3189373776・W4366341216、NeRF の W4390871896）。

### Fixed — テーマ依頼の進み具合バーと所要時間の目安を実測に合わせる（#665）

- 依頼フォームは公開済みの分野を生成しない（「既に生成済です」と案内する）ので、実際に走る生成はいつも初めての分野。その実測（Semantic Segmentation: 依頼から公開まで約 11 分、論文収集 508 秒・自動検査 92 秒・公開 47 秒）に合わせ、バーの工程ごとの目安を古い値（生成 8 分・自動検査 6 分・公開 4 分）から 生成 6 分・自動検査 1.5 分・公開 1 分・受付と順番待ち 5 秒にした。百分率の範囲と、工程の中では時間で進むが次の工程の先頭には届かず、実際の工程が変わるまで待ち、戻らない作りは同じ。
- 目安「通常 15〜25 分」「目安 15〜25 分」を「目安: 多くの場合 8〜12 分（初めての分野の場合）」にし、入力欄の説明と受付メッセージも「多くの場合 8〜12 分」にした（取得先が混み合うと最大 40 分ほど）。経過 13 分を過ぎたら一度だけ「通常より時間がかかっています（混み合っている場合は最大 40 分ほど）。」と出す。
- 読み上げ: 1 秒ごとに変わる経過時間を読み上げの対象から外し（枠全体の aria-live をやめ、経過時間は aria-hidden）、工程の変化と 13 分の注意だけを丁寧に知らせる。
- 「自動検査」の工程が何をしているか（公開前の機械的な検査: 形式・識別子・関係の根拠・公開の関門。データだけの更新では型検査・全テストは公開後に続く）を進み具合の下に書いた。設計 41 の R2-59 に再測定の値を記録した。web だけの変更。

### Fixed — 評価結果の報告の仕方の違い（「evaluation results … differ from those in [9]」）を対比の強い関係にしない（#663、#588 D8:A）

- 「評価結果の数値（results / numbers / accuracy）が引用先で報告されたもの（those reported in / those in [n]）と違う」「結果が報告・評価・測定される仕方が違う」「評価・報告の手順のせいで違う」と述べる文は、手がかり（differ from など）があっても強い関係（contrasts）にせず、対象のない比較にする（強い関係を減らす向きだけ）。State Space Models の BlackMamba ← Mamba の誤りの型。scores / metrics の違い、計算の仕方（computed）の違い、「評価の設定が違う」だけの文は手法の対比として強い関係のまま（7 文をテストで固定）。
- 公開中の強い関係 132 本の再生で変わるのは BlackMamba ← Mamba の 1 本だけ（contrasts → baseline_only）。監査済み 4 テーマは同一、「differ(s) / different from」を含む手法の対比 5 本も変わらない。金データに 3 本（誤り 1・正しい例 2）を追加し、精度は 65/70 = 0.929。公開データはこの変更では変わらない。

### Added — 人が読んで判定した「隣接分野」の印をカードに出す・話題外の指標を置き換える（#594 D9:A）

- `data/config/theme_adjacent_nodes.json` に、テーマごとに人が読んで隣接分野と判定したノード（id・題名・型）を置き、サイトが読み込み時（sha256 の確認と厳密な解析の後）にノードへ `field_note: "adjacent"` を足して、カードに「隣接」の印（読み上げの名前つき）と「この図の読み方」の説明を出す。最初は Prompt Tuning の 9 本（12/03 の読み直しで話題外とした FLAN・T0・Least-to-Most など）。id と題名が両方一致したときだけ付き、知らない id は無視する。
- 公開されるノード・辺・`lineage.json` のバイト・監査・品質表は変わらない。スキーマのノードに任意の `field_note`（`adjacent` のみ）を足し、契約の検査と web の解析をそろえた。
- #560 の合格線の項目 9 を「題名に prompt を含まない数 ≤ 10」から「読んで判定した話題外の本数（型別）」に替え、基準値 9/69（Prompt Tuning、2026-12-03）を設計 41 に記録した。

### Fixed — 「While X …, our <application> of …」の継承の読み替えを同じものを使う文に限る・SSM の 2 系統テストを合成データにする（#588 D8:A）

- R2-31 の規則（範囲の対比を extends に読み替える）は、「our … application / use … of」の目的語が while の節と同じ語のときだけ効くようにした。別のものを述べる文は対比にも戻さず、強い関係でない比較にする（強い関係を減らす向きだけ）。監査済み MoE の Shazeer ← Eigen は extends のまま。公開中の強い関係 129 本の再生で変わるのは 0 本（監査済み 4 テーマを含めバイト一致）。金データに合成の難しい例 3 本（id 113〜115）を追加し、再生の精度は 63/68 = 0.926。
- `apps/web` の State Space Models の 2 系統テスト（#483・#521 U8）は公開中の `lineage.json` を読まず、合成の 2 系統の系譜で確かめる。SSM を作り直して古典統計の系統が抜けても promote のテストは止まらない。公開データはこの変更では変わらない。

### Fixed — speculative-decoding の EAGLE と SpecInfer を引用数の上限の免除に足す（#557 D1:A）

- 11/28 の棚卸しで、免除に当たらないのに今の OpenAlex 値で上限（seed 最大 426 × 2 = 852）を越えていた 2 件（EAGLE 859、SpecInfer 872）を `data/config/lineage_ceiling_exempt.json` に足した（#559 と同じやり方。免除するのは上限だけで、denylist・話題の判定・ほかの絞り込みは今まで通り、辺も強制しない）。EAGLE は `supersedes` の端点なので、作り直しで強い関係 1 本が黙って減るのを防ぐ。
- 題名のパターンは EAGLE-2・EAGLE-3 や似た題名には当たらない（合成ケースのテストで確認）。公開ファイルはこのマージでは変わらず、speculative-decoding を作り直したときに 2 件が落ちなくなる方向だけに効く。

### Fixed — キャッシュの指紋の失敗で generate が落ちない・保存を飛ばさない（#654、#652）

- 指紋は保存を省くための最適化にすぎないので、両方の指紋ステップを `continue-on-error: true` にした。保存の条件は、保存直前の指紋が空（失敗・スキップ）なら必ず保存する。これまでは両方の指紋が空だと「等しい」と判定され、保存を飛ばす穴があった。
- 回帰テスト: 長い名前のファイル約 20,000 本ずつ（`s2expand_*.json` と `embeddings/` の深いディレクトリ）で前後の実スクリプトが通ること（旧形式はこの規模で `Argument list too long`）、再実行で同じ値、1 ファイルの変更でそのキャッシュの指紋だけ変わること、読めないファイルがあると非 0 で終わり `GITHUB_OUTPUT` に何も書かないこと、保存条件が空の指紋を「変わった」と扱うこと。

### Fixed — キャッシュの指紋が引数列の上限で generate を落とす（#652）

- #647 の指紋で、ファイルの一覧を `sha256sum` の引数に直接渡していたため、`Argument list too long` で generate が落ちた。`xargs -0` 経由に直した。指紋の判定は変えない。

### Changed — topic gate の pool の S2 abstract fallback を 1 回の一括要求に先読みする（#644、#570・#604）

- 実測: Prompt Tuning の再依頼（run 47544092117・46932667500）で topic gate の準備が 58〜80 秒。OpenAlex の pool のリストは #626 で先読み済み（`requests=31 used=31`）で、残りは pool の 20 本のリストごとに 1 回ずつ送る S2 `/paper/batch`（abstract fallback、ゲート専用）の列だった（pacer 1.25 秒間隔 × 約 20 要求、429 の sleep 31〜39 秒）。
- pool のリストを先に全部読み、abstract の無い候補の id をまとめて 1 回（250 件ごと）の `/paper/batch` で先に取る（`S2AbstractPrefetch`）。各リストの fallback は今までどおりの順・同じ条件で走り、預かった答えをネットワークの代わりに受け取るだけなので、判定・memo・統計（asked/filled/title-mismatch/not-found/failed-chunks）・`MAX_FAILED_CHUNKS` は同じ。先読みも同じ pacer（鍵ありで 1 秒 1 要求）・鍵・再試行・429 の計測を通る。先読みが失敗したら何も預けず、各リストは今までどおりネットワークへ行く（fallback の failed-chunks には数えない）。先読みは最初に失敗したチャンクで止まり（その後の先読みチャンクは送らない）、fallback の failed-chunks が `MAX_FAILED_CHUNKS` に達していれば送らない。S2 が劣化しているときに増える要求は、失敗した先読みチャンク 1 つまで。一部だけ預かっているリストのチャンク（成功した先読みチャンクと失敗したチャンクにまたがる）は、今までどおり全体をネットワークに尋ねる。
- 証明（`s2AbstractPrefetch644.test.ts`）: 6 通りの失敗の型と、250 件を超えて先読みが 2 チャンクになり 2 つ目だけ失敗する場合（両方にまたがるリストはリストごとの経路に戻る）で、紙の `_gate_abstract`・統計・`tried`・S2 に尋ねた id がそろい、topic gate つきの BFS（depth 2）がノード・エッジ・admission・gate meta まで一致。先読みの答えが違えば検出する負の対照つき。pool の中身は #644 前の交互の順（`related()` を 1 リストずつ）で作った pool と一致する。
- 見積もり: topic gate の準備 58〜80 秒 → 約 10〜20 秒（依頼→公開で約 −40 秒）。ログに `s2 abstract prefetch: ids= chunks= failed= served= partial= unused=` を 1 行出す。`PAPERPILOT_S2_ABSTRACT_PREFETCH=off` で今までの動き。

### Fixed — OpenAlex の検索が 5 秒で打ち切られたときにログに出す（ログのみ、#618）

- OpenAlex は検索を 5 秒で打ち切り、`meta.timed_out: true` 付きの 200 で途中までの結果を返す（#558 の調査 D6）。テーマの seed 検索（`discoverSeedsViaOpenalex`）と collect の検索で、このとき `openalex search timed out: query=… returned=N` を 1 行 warn する（両方とも同じ `query=` キー、クエリは 120 文字で切る）。結果はこれまでどおりそのまま使い、完全性・公開の判定・戻り値は変えない（打ち切りの頻度を測ってから扱いを決める）。

### Fixed — 版番号付きの名前（P-Tuning v2）の学会版を preprint にまとめる（#637）

- 版違いの統合規則（R2-70、`versioned-title-v1`）がコロン前の名前をそのまま比べていたため、arXiv の「P-Tuning v2: …」（2021）と ACL の「P-Tuning: …」（2022）が別ノードになっていた。名前の末尾の `v<数字>` を外して比べる（数字だけの語は外さない）。版番号は落とすことだけを認め、違う版番号同士（v2 と v3）や、版番号付きの側が後の年の組（続編）はまとめない。著者の「姓, 名」は #638 の共通関数で読む。
- 公開 14 テーマの再生でまとまるのは GNN-RAG と P-Tuning v2 の 2 組だけ（監査済み 4 テーマは 0 組）。公開ファイルはこの変更では変わらず、作り直したテーマでだけ反映される。

### Fixed — 「姓, 名」形式の著者名の姓を全箇所で同じ規則で読む（#638）

- 著者名から姓を取り出す 9 関数（10 箇所）が「空白で分けた最後の語」を姓にしていたため、OpenAlex 由来の `Dao, Tri`・`Hamilton, William L.` から `tri`・`L.` を取っていた。`@paperpilot/core/author-name` に共通の読み取り（カンマがあればその前が姓、`Jr.`/`III` の接尾辞を除く（`Daumé III, Hal` の姓の側の接尾辞も）、`van der`・`de` などの小文字の前置詞は姓に含める）を置き、版違いの統合・arXiv HTML の参考文献照合・DBLP の venue 補正・S2 による著者の置き換え判定・略称の版判定・GitHub の owner 判定・カタログの要旨差し替えの著者一致・帰属表記・BibTeX キーのすべてで使う。
- 公開データ（`lineage.json` など）は変わらない。デプロイで変わる表示は 28 ノードの帰属表記（例 `Jason et al.` → `Wei et al.`、`L. et al.` → `Hamilton et al.`）と 26 ノードの BibTeX キー（例 `jason2022chainofthought` → `wei2022chainofthought`）。公開 14 テーマを旧・新のコードで再生し、版違いの統合・版の辺・S2 の著者置き換え・GitHub の owner 判定の結果が全テーマで同一であることを確認した（監査済み 4 テーマを含む）。
- 比較キーは姓の最後の語のハイフン・ダッシュ（U+2010〜U+2013）・アポストロフィ（U+2019）を外してつなげる（`Cohen-Or`・`CohenOr` → `cohenor`、`O’Donoghue` → `odonoghue`）。分けて最後の部分だけを取ると、S2 の著者置き換え判定と要旨差し替えの著者一致で `Cohen-Or` と `CohenOr` が一致しなくなるため。比較キーはアクセントも除く（略称の版判定・S2 の著者置き換え判定では新しい挙動）。BibTeX キーは前置詞を含む（`Aäron van den Oord` → `vandenoord…`、公開 14 テーマの第 1 著者には該当なし）。

### Docs — design 54 に 5 分を切るための残りの短縮と、実装しない固定費の実測（#645、#570）

- 基準の run 47544092117（再依頼）で依頼→配備完了 300 秒。topic gate の準備 58〜80 秒の律速は OpenAlex ではなく S2 abstract fallback の要求の列（#626 の先読みで OpenAlex は待ちの間に取れている）と分かった。実装した 4 つ（#644 S2 abstract の一括先読み、#642 付属ファイルを公開の後に（D3 採用）、#643 保存の省略・検査の並行）の見積もりの根拠と本番で見ることを §3.8 にまとめた（合計で約 210〜245 秒の見込み）。
- 実装しないもの: promote と fast-publish の install の共有（別 runner。役割ごとの小さい store でも 1 ジョブ約 2〜3 秒）、generate の `--filter` install（store の復元は変わらず、install は 1.4〜3.6 秒）、BFS の段の OpenAlex の先読み（次のリストが前の判定で決まる）。

### Changed — 変わらないキャッシュの保存を省き、fast-publish の読むだけの検査を並行にする（#643、#570）

- generate ジョブの終わりの fetch cache の保存（約 2 秒）と topic-embedding vectors の保存（post、約 4 秒・36 MB）は、warm の再依頼で中身が変わらなくても毎回走り、promote の開始を遅らせていた（run 47544092117: 16:50:23→16:50:29）。復元の直後と保存の直前に、各キャッシュのファイル名と中身の sha256 をとり、同じなら保存しない。fetch cache は今までどおり失敗した run でも保存し（`always()`）、vectors は今までどおり成功のときだけ保存する（vectors は `actions/cache` から restore＋save に分けた）。指紋がどちらか欠けたら保存する側に倒れる。
- fast-publish の公開前の読むだけの検査 5 つ（data-only 検査・seed 監査・品質監査・索引検査・web build の照合、各 0.9〜2 秒）を 1 つの step で並行に流す。各ログはまとめて出し、1 つでも落ちれば step が落ちて配備しない（PUB-44 の順の記述を更新）。
- 見積もり: warm の再依頼で約 −5 秒（保存）と約 −4 秒（検査）。新しい分野ではキャッシュが変わるので保存は今どおり。

### Docs — promote の準備を generate と重ねる案を測って評価した（#627、#570）

- 実測（run 46932667500・46920731609）: promote の 112〜118 s のうち候補が来る前にできるのは runner の割り当て・checkout・setup-pnpm（pnpm store のキャッシュ復元 7.4 s を含む）で約 21 s。検証の表と web build はデータに依存する（copy-data がデータを配備物に入れる）。
- 別ジョブの prewarm は短縮約 0 s（store のキャッシュはすでに命中で、復元は各 runner が払う）、web build を先に作ってキャッシュに入れる案は配備物にキャッシュが入るので採らない。promote を generate と同時に起動する案は約 −16〜−19 s だが、受け渡し・権限・re-run の扱いが変わり本番でしか確かめられないので、判断（D4）を `docs/design/54-fast-publish.md` §3.7 に残した。ワークフローは変えていない。

### Fixed — OpenAlex の一括取得で抜けた ID をログに出す（ログのみ、#618）

- `fetchOpenAlexWorksByIds` が、200 で読めたページについて要求した ID と返った ID を突き合わせ、差があれば `openalex by-ids missing: requested= returned= missing= unrequested= ids= unrequested_ids=` を 1 行 warn する（ID は各 20 件まで。例外を投げる経路では throw の前）。戻り値・例外・失敗 chunk の数え方・キャッシュは変えない。`missing` には OpenAlex で統合された work（別 ID で返る）も入るので、`unrequested` と並べて読む。

### Security — ws を overrides で 8.23.0 に（Dependabot #54、GHSA-37g9-w4hg-h9qr、#634）

- wrangler → miniflare 経由の `ws@8.21.0`（自動 pong の上限なしによるメモリ枯渇 DoS）を root の `pnpm.overrides` で `8.23.0` に上げた。ws はローカル実行環境だけで使われ、本番 Worker のバンドルには入らない。

### Docs — design 54 にステップ別の実測と残りの削れる所（#628、#570）

- run 46920731609（data-only 高速経路の再依頼）で、読者に見えるのは Cloudflare の配備完了の時点で依頼から 388 秒（fast-publish の終わりは 404 秒。差は配備後の deployment id・smoke・upload）。固定費（ジョブの待ち・起動・checkout・setup-pnpm）は約 89 秒、生成 step 147 秒のうち S2 abstract fallback の 429 待ち 40 秒と cross-node の OpenAlex 待ち 53 秒が大きい。
- 各 step を「削れる・重ねられる・残す・要判断」に分け、短縮案を秒・リスク・要判断で順位づけした（§3.5）。setup-pnpm の 1 回目の setup-node を省く案（#624、PR #625）は実測で約 1 秒しか縮まなかった（数秒の大半は最初の node の起動で、次の step に移るだけ）。判断の要らない案をすべて入れて再依頼で約 305 秒、新しい分野は arXiv の 15 秒間隔が律速で G1（要判断）なしでは 5 分に届かない。

### Changed — OpenAlex のリストを使う順のまま同時 4 本で先読みし、生成の cross-node と topic gate の準備を短くする（#626、#570 G4）

- 実測: Prompt Tuning の再依頼（run 46916834597・46920731609）で cross-node が 52〜53 秒。S2・arXiv の要求がほぼ 0 で、OpenAlex の参照リスト（work 1 件＋参照先の一括取得）を 1 件ずつ待っていた（run 全体で calls=160、list 88・singleton 71）。
- cross-node のノードと topic gate の pool の seed は段の始めにわかるので、その OpenAlex のリストを同時 4 本・8 ジョブ先までで先に取り、歩く側は今までどおり順に読む。先読みは OpenAlex gate の下の HTTP 層で答えを預かるだけなので、予算の breaker・run の memo・gate の数・キャッシュの書き込み・完全性台帳は今と同じ順・同じ条件で働く（同じ答えなら `lineage.json` とキャッシュがバイト一致、要求の集合も一致することをテストで確認）。読まれなかった先読み（段の途中で日次予算が尽きたときだけ）は `openalex prefetch [...]` 行の `wasted` に出る。
- `PAPERPILOT_OPENALEX_PREFETCH=off` で止められる。見積もり: 再依頼（warm）で約 −35〜−50 秒。新しい分野（cold）は arXiv HTML の間隔が律速なので効果は小さい（`docs/design/54-fast-publish.md` §3.5）。

### Changed — arXiv HTML の取得を seed の分だけ先に始め、全 arXiv 要求を 1 つの 15 秒 pacer に通す（#605、#570 G1'）

- 実測: 新しい分野の初回（NeRF、run 42951764398）は arXiv HTML 17 件の 15 秒間隔（16 × 15 = 240 秒）が BFS＋cross-node の 243 秒をほぼ埋めており、S2/OpenAlex の処理はすでに間隔の待ちに重なっていた。重ねられる空きは topic gate の準備中（16 秒）だけ。depth 2 の cold（regen 46281321762）では最初の 10 件がちょうど 10 個の seed のページで、その前の topic gate の準備 77 秒は arXiv が空いていた。
- BFS が最初に読む seed 自身の arXiv ページを、seed が決まった時点から空いている枠で取得する（`ArxivHtmlContextSource.prefetch`）。先に取った応答は需要側が読むまで使わず、予算・#527 の予約・メモ・キャッシュ・429 での停止は需要側で読む時点に今までどおり適用するので、ノード・エッジ・根拠・出典は同じ（同じ入力でバイト一致をテストで確認）。需要側の要求が先読みより常に先。`PAPERPILOT_ARXIV_HTML_PREFETCH=off` で止められる。
- arxiv.org への要求はすべてプロセスで 1 つの pacer（`processArxivPacer()`）を通る。1 度に 1 件、要求の開始の間は必ず 15 秒以上。auto-expand の 2 回目の build や会議の edition lineage でも共有し、`RUNNER_TEMP` の stamp で続けて動くプロセスの間でも 15 秒を守る。要求ごとに `arxiv html: GET <id> (demand|prefetch)` を 1 行出す（次の実測用）。
- 見積もり: 新しい分野の depth 1 で約 −15 秒、depth 2 の cold で最大約 −75 秒、再依頼（seed のページがキャッシュ済み）はほぼ 0。5 分の目標には arXiv 取得枠の縮小（G1、要判断）が別に要る（`docs/design/54-fast-publish.md` §3.4）。
### Fixed — promote の検証中のテストに promote 自身の env が漏れ、theme-on-demand の公開が落ちていた（#621）

- #607（#601）で promote step に `PAPERPILOT_PROMOTE_WEB_OUT` を足したあと、promote が全検査を流すとき（最後の正常な公開からコードや docs が変わっていて data-only にならないとき）に、検証の `pnpm -r test` の中の `release/cli.test.ts` が fixture の promote で web build を書き出そうとして `validated tree has no apps/web/out to export` で失敗し、公開が止まっていた（run 46911144839）。
- promote の refresh・検証の子プロセスには、promote 自身を動かす変数（`PAPERPILOT_PROMOTE_*`・`PROMOTE_*`・`PAPERPILOT_PROMOTION_TEST_MODE`）と GitHub の step ファイル（`GITHUB_OUTPUT`・`GITHUB_ENV`・`GITHUB_PATH`）を渡さない。検証中のテストが本番 job の出力ファイルに書き込むこともなくなる。`release/cli.test.ts` の子プロセスの env も同じく外す。
- promote 本体の書き出し（検証した tree の `apps/web/out` に build manifest を付けて渡す）は変えない。`apps/web/out` がない tree では今までどおり失敗する（テストを追加）。

### Added — S2 の 429 の様子を run の summary に 1 行で出す（#612、#570 調査）

- 鍵ありでも S2 への要求の約半分が 429（34/61、91/169、7/14）なので、原因（S2 側の負荷か、実際の送信間隔が 1.25 秒より詰まっているか）を確かめるため、`s2 citations summary` の直後に `s2 429 telemetry: count=… retry_after_present=… retry_after_max_s=… gap_before_429_ms_min/median=…` を出す（theme の build と会議の edition lineage）。間隔は共有 pacer の前回送信からの実測。
- 待機時間・再試行回数・送信間隔は変えない。出すのは数値だけで、鍵・ヘッダの値・URL は出さない。`/paper/batch`（引用数・要旨の補完）の 429 は数に入らない（`requestWithRetry` 経由のため。間隔の計測には含まれる）。
### Changed — 深さ 2 で公開済みのテーマの再依頼で depth-1 の前段を省く（#606）

- `theme-on-demand.yml` の quick step に `--match-published` を足した。公開済みの `meta.depth` が 2 以上なら最初から depth 2（10 seeds・width 12）で作り、捨てられていた depth-1 の前段（run 46696570974 で 63 秒、46237172207 で 73 秒）を省く。新しい分野と depth 1 で公開済みのテーマは今までどおり depth-1 を quick 公開して upgrade する。公開ガード・公開基準は変えていない。前段の depth-1 が公開ガードを通る稀な場合も、公開済みが depth 2 なら depth 2 で作る（regen の R2-37 と同じ扱い）。
### Docs — 高速公開（#570）マージ後の実測を design 54 に記録

- PR-A（#607）・PR-C（#609）マージ後の再依頼 run 46696570974 で、依頼から公開まで 604 秒（generate 444・promote 87・fast-publish 60 秒）。design 54 の状態行と §3.3 を更新した。

### Changed — データだけの変更は公開前の安全検査だけで公開し、全検査は公開後に（#603、#570 PR-C）

- ユーザー決定（2026-12-02）: D1 = data-only 高速公開を採用、D2 = 公開後の全検査が落ちたら警告のみ、D3（付属ファイルを後で公開）は採らない。
- 最後に記録された正常な公開から、テーマのデータ（`data/published/themes/<slug>/`・manifest・品質表）しか変わっていないとき（新しいテーマも含む）、promote は公開前の安全検査だけ（テーマの契約・publish guard・監査・データを読むテスト・skip なし・bundle 検証）を流し、release は `fast-publish` 1 ジョブで照合・公開・smoke する。lint・typecheck・全テスト・独立ビルドの比較は公開後に並列で流し、落ちたら run を赤にして issue（ラベル `post-publish`）を開く。自動ロールバックはしない。
- コードや設定、ワークフローが 1 つでも変わっていれば従来どおり全検査の後に公開する。release 側で高速経路が使えない（正常な公開の記録が変わった・照合できない）ときも、promote の data-only の検査を流用せず、通常どおり全検査の後に公開する。symlink などの通常でないファイルや 20 MiB を超えるファイル、Actions 以外が作った公開記録は data-only と認めない。見積もりは promote＋公開で約 5.8 分 → 約 2.2 分（`docs/design/54-fast-publish.md`）。

### Changed — 公開の admit・deploy・smoke を 1 つのジョブに（#602、#570 PR-B）

- `pages-release.yml` の 3 ジョブを `publish` 1 つにまとめ、ジョブの起動・checkout・setup の重複（約 35 秒）を減らした。検査の順序と中身は同じ（鮮度確認 → marker → deploy → deployment id → smoke 2 つ）。Cloudflare の秘密は deploy と id の step だけ。`record` は deploy と smoke まで通ったときだけ。develop 以外の ref は build の最初で失敗させる。
- ジョブ単位の `concurrency`（`queue: max`）は受け付けられることを試したが、本番の group は rollback と共有なので workflow 単位のまま。

### Changed — 公開で web を 1 回だけ作る（#601、#570 PR-A）

- theme-on-demand の promote が検証した木で作った `apps/web/out` を artifact にし、release の build ジョブは作り直さずに使う。使う前に、別ジョブ（読み取り権限だけ、exact SHA の checkout）で commit・木の一致と、配信するデータが git とバイト一致することを確かめる（`verify-web-artifact`）。artifact を取れないとき（upload 失敗、保持 3 日を過ぎた re-run）は git から build する。公開後の `full-validation` は独立に作り直したビルドと実際に配備した `cf-pages-<sha>` を比べる（`compare-rebuild`: ページとファイルの一覧とデータのバイト。HTML/JS のバイトは比べない）。
- 見積もり: 公開までが約 25 秒短くなる。実測と 5 分目標の計画は `docs/design/54-fast-publish.md`。regen など他の呼び出し元は従来どおり。

### Changed — theme-feeds の OpenAlex 取得枠を run 全体 120 → 200 ページに（#599）

- run 46329334287 で取得が上限 120 ちょうどで止まり、最後の vision-transformer が `pages=14 (truncated)` だった（#535 の再発）。1 テーマの上限 `--max-pages 20` は変えない。費用は 1 回最大 $0.02（鍵の日枠 $1 の 2%）。

### Changed — 評価用の候補集めで OpenAlex の concepts を取らない（#558）

- 評価用の道具 `collectRelevanceCandidates.ts` だけの変更。非推奨・凍結の concepts を works の `select` と `/concepts?search=` から外し、出力の候補と `openalex_search` から `concepts` キーごと消した（評価 CLI は #582 でキー無しを「データなし」と数える）。生成経路・公開データ・公開基準・関係判定は変わらない。

### Fixed — 公開版に引用の詳細が付くと失敗するテスト（#596）

- `core.test.ts` の R2-74 のテストが、公開版に `citation_detail_version` が無いことを前提にしていたため、作り直した版（項目が付く）で失敗し、promote が止まった。項目があってもなくても通る形にした。

### Added — 辺に引用の詳細（`citation`）を任意項目で足した（データ側、#592）

- `lineage-artifact-v1` に任意の辺の項目 `citation`（引用の種類 `function`・根拠の種類 `basis`・規則 ID・S2 の引用意図・影響の印・根拠文のハッシュ）と `meta.citation_detail_version` を足した。`builds_on` は `extends` の辺だけ、`contrasts` は `contrasts` の辺だけ、ほかは `baseline_only` の辺だけ、とスキーマで縛る。項目のない既存ファイルはそのまま妥当。
- 生成側は Semantic Scholar 由来の辺（引用文の規則、S2 の参考文献リスト）にだけ出す。最終的な関係が規則自身の判定と違う辺（LLM の答え・格下げ）には出さない。関係・確信度・根拠文・強い関係の数・公開の基準は変えない（公開中の辺 3,612 本の再生で差は 0 本）。`PAPERPILOT_CITATION_DETAIL=off` で止められる。
- 表示はまだ足していない（言い方はオーナー判断待ち）。公開データは作り直していない。

### Fixed — 「Semantic Scholar が影響の大きい方法論の引用と判定」の印が本番に出ていなかった（#590）

- 公開データの読み込み（`parseArtifact`）が辺を固定のキー一覧で作り直していたため、#444 の `s2_signal` を捨てていた（Prompt Tuning は生のファイルに 91 本あるのに、読み込み後は 0 本）。印を持つ辺だけ、値が `influential_methodology` のときに残す。表示の規則（普通の引用の辺だけ・関係ラベルと強い関係の数は変えない）は #444 のまま。

### Changed — 強い関係の誤りの型 4 つを狭めた（#588）

- 公開中の強い関係 83 本の独立な再読（精度 0.71）から、型 2・3・4・6 を規則で狭めた。
  - 「we also show a … variant of X」「the extended S6 layer used by Mamba」のように、既存の変種を述べるだけの文は拡張ではない。
  - 設定（「X's tuned setting」）・データ量（「our method requires more training data」）・可視化（「unlike X that visualizes …」）の対比は、手法の対比ではない。
  - 「In contrast to previous LTI SSMs, our … leverages the mechanism introduced in Mamba」のように、対比の相手が第三者で被引用論文が採用側の文は対比ではない。
  - 「a generalization of NeRFs and similar methods」のように、被引用論文が括りの一員にすぎない文は拡張ではない。
- 型 5（Shazeer ← Eigen の While 文）と型 2 のうち監査済み Graph Neural Network の 2 本（DiffPool・VGAE）は、人の監査と既存の決定（R2-21・R2-31）が正しいとしているので変えていない。再監査はユーザー判断。
- 公開済みの強い関係 135 本を新旧の規則で再生すると、変わるのは誤り（または不明）の 7 本だけ（NeRF 3・Prompt Tuning 1・State Space Models 3）。監査済み 4 テーマは 0 本。金データは 112 本になり、再生の精度は 0.925。

### Changed — 強い関係の誤りの型 3 つを狭めた（#586）

- 公開中の Prompt Tuning の強い関係 8 本を引用文で読み、誤り 4 本（精度 50%）から 3 つの型を直した。
  - 「a variant of the T5 … model (Raffel; Lester)」のように、著者・年の群引用で名前が出る別の作品のモデルの変種は、利用であって拡張ではない。
  - 「While we confirm X's finding …」は同意で、対比ではない。
  - 同じ設定値（9 層と 12 層など）の比較は、別の手法との対比ではない。
- 4 つ目（群引用の末尾の根拠を「unlike direct models」の対比に取る型）は、正しい例と同じ形で、規則では分けられない。金データの既知の穴として記録した。
- 公開済み 14 テーマの強い関係 86 本を新旧の規則で再生すると、変わるのはこの 3 本だけ（どれも Prompt Tuning の誤り）。金データ（強い関係 99 本）の正しい辺は 1 本も落ちない。

### Changed — 公開の validate は、promote が検証した木と同じなら再検証せず並列に回す（#570）

- theme-on-demand が promote の `validated_tree` を pages-release に渡す。pages-release は、呼び出し元が theme-on-demand で、渡された木が checkout の木と一致するときだけ、validate の lint・typecheck・web build・全テスト・no-skip を飛ばす（監査 3 つは残る）。見込みは公開 1 回あたり約 2.5 分の短縮。
- 飛ばした 5 つは、新しい `full-validation` job が同じコマンドで並列に流す。deploy は待たないが、失敗すると run が赤になり、known-good の `record`（rollback の対象）はその成功を待つ。build job（git から独立に web を作って検証）はそのまま。
- 木が違う・呼び出し元が違う・attested_tree が空のときは、今までどおり validate が全部流す。

### Changed — promote が release と同じ検査を流し、検証した木の ID を出す（#570 の準備）

- promote の検証表に、release の validate と同じ typecheck・JSON レポータ・no-skip gate を足した（promote は約 13 秒長くなる）。
- 検証の前に promote 対象を stage して木（`git write-tree`）の ID を取り、検証のあとにもう一度 stage して比べる。検証が promote 対象のファイルを書き換えていたら、push せずに止める。
- promote が push した commit の木の ID を `validated_tree` として出力する（theme-on-demand の promote job の output にも追加）。まだ誰も使っていない。次の PR で release が自分の checkout の木と比べる。

### Fixed — PC で「選択中」の帯を図の枠の上端に置き、カードを押したときの再センタリングを止める（#521）

- 画面幅 640px 以上では、帯を図の枠の先頭にある高さ 0 の sticky な枠（`top-2`）に置く。従来は画面の下端に固定していたため、1280×800 で画面下端にまたがるカードを押すと帯がそのカードを 34px 覆っていた。640px 未満（スマホ）は従来どおり木の下に置く。
- パーマリンクのスクロールは、ページを開いたときの URL の id だけを対象にする。カードを押して URL に書き戻された `?focus=` で、図の枠が押したカードへ再センタリングされていた（LoRA で 157px）。
### Changed — OpenAlex に `mailto` を送らない（#558）

- OpenAlex は polite pool を廃止し `mailto` を無視するので、OpenAlex への要求 6 か所（収集の `OpenAlexSource`、会議の家系図、テーマの `openalexFetch`・`mapS2PapersToOpenalex`、評価用の 2 道具）から連絡先メールを外した。取得結果・ディスクのキャッシュのキー（評価用 `apiRelationsCli` は従来の URL でキーを作る）・Crossref など他所へ送る連絡先は変えていない。
### Changed — identity-aliases の一致テストを O(n) の検査に（#570）

- `packages/core` の agreement テストのうち identity-aliases-v1 の 1 件を、schema から `uniqueItems` だけを外した ajv 検査と、ajv と同じ等しさ（JSON の深い比較、オブジェクトはキー順を問わない）での O(n) の重複検査に替えた（ローカル 17.7 秒 → 0.07 秒）。小さな合成配列で ajv（`uniqueItems` あり）と判定が一致することを新しいテストで固定した。本番の validator・schema・Python の判定記録・公開データは変えていない。

### Changed — 公開の checkout を全履歴の取得に（#570）

- CI で測ると、runner の浅い（depth 1）checkout が 21〜30 秒、全履歴が 5〜6 秒だった（同じ job で 3 回ずつ交互に）。pages-release の validate・build・deploy・smoke・record と、theme-on-demand の生成 job の checkout を `fetch-depth: 0` にした。検査・ref・権限は変えていない。見込みは公開 1 回あたり最大 約 100 秒の短縮。

### Added — seed 候補の一覧と順位を generate ログに出す（#573）

- OpenAlex の seed 検索 1 回ごとに見出し（キーワード・per-page・返った件数）と候補ごとの行（順位・id・年・引用数・relevance・題名 80 字）、速度スコアの並べ替え 1 回ごとに候補ごとの行（速度・重み・スコア・選ばれたか）、最終の seed を 1 行（`seeds: final …`）、いずれも info に出す。作り直しで seed が入れ替わる理由（#560 の検索窓の端の揺れ）を次のログで確かめるため。選び方・取得パラメータ・公開内容は変えない。
### Fixed — OpenAlex の非推奨の形と、もう返らない項目の読みを整理（#558）

- 会議の家系図（`buildConferenceLineage.ts` の `resolveOral`）の題名検索を、非推奨の `filter=title.search:<題名>` から `search.title=<題名>` パラメタに替えた（料金は同じ。題名のカンマが OR の区切りとして読まれなくなる）。失敗時のメッセージは `search.title='…'` を出す（Python 版から凍結した期待エラー文 `subject_failure.expected.json` もこの 1 行だけ替えた）。
- 収集の OpenAlex 取得元（`collect/sources/openalex.ts`）から、API で削除済みの `host_venue` を読む後方互換の分岐を消した。venue は `primary_location.source.display_name` だけから入る。Python 版とのパリティ用フィクスチャは変えずに一致する。
### Changed — 不完全な作り直しの拒否理由に「OpenAlex の統合で ID が変わっただけ」を別に数えて出す（#504）

- 取得が不完全な作り直しが、公開済みの中心論文・ノードの欠けで拒否されたとき（exit 4）、欠けたノードのうち新しい結果のノードと DOI か arXiv id が一致するものを「統合らしい（old -> new、最初の 3 組）」として数え、統合先に読み替えると戻る辺の数も添える。id は一致するが題名が大きく違う組は「id 一致・題名不一致」として別に数える。題名だけの一致は数えない。数えるだけで、拒否の判定・exit コード・`--allow-incomplete` は変えない。

### Changed — S2 キー付きの 429 の待ちを短くした（#570）

- CI で 20 要求ずつ間隔を変えて測ったところ、429 の割合は間隔によらず 40〜65%（1.25 s: 65%、2.5 s: 40%、5 s: 55%）。S2 側の絞りで、待ちを延ばしても減らない。キー付きの 429 は、S2 の規約（指数バックオフ）を守ったまま、待ちを 1→2→4→8 s（上限 8 s）に短縮し、429 は最大 12 回まで再試行（Retry-After は優先）。5xx・ネットワークエラーは従来どおり（6 回、2→60 s）。キーなしは変更なし。
- 続き: 被引用数（`s2CitationCounts`）と要旨補完（`s2AbstractFallback`）の `/paper/batch` も、キー付きの 429 を同じ 1→2→4→8 s の指数で待つ（従来は requestWithRetry の 2→4→8→16 s。再試行回数・Retry-After の扱い・全体の期限 90 s／取り直し 30 s は不変）。要旨補完の再試行も共有の S2 pacer を通す。requestWithRetry に任意の `retry429.initialBackoffMs`・`maxBackoffMs`・`label`（WARNING 行に `[s2-citation-counts]` などを出す）を足した。既定値は変えない。

### Fixed — S2 で補った要旨が 2 回目の一覧で付かず、要旨のない中心論文が落ちる（#566）

- BFS は同じ seed の参照・被引用を 2 回読む（話題ゲートの母集団と BFS 本体）。2 回目はキャッシュから作り直した別のオブジェクトで、問い合わせ済みの id は聞き直さないため、#560 の補完が効かず CoOp などが落ちていた。取れた S2 の題名と要旨を 1 回のビルドの間だけメモリに覚え、同じ id の新しいオブジェクトにも（題名が一致するときだけ）付け直す。問い合わせの回数・打ち切りの上限・公開物・キャッシュは変わらない。
### Fixed — S2 の 403 を区別して記録し、LLM 無効なのに Groq の上限と出る警告を直す（#564）

- S2 の要約行に `forbidden=<n>`（403 の数）を足し、1 回以上あれば `::warning::` の 1 行（キーが無効か一時遮断）を出す。403 の扱い（再試行しない・ブレーカーに数えない・unreachable として失敗に数える）は変えない。
- 分類失敗率 30% 超の警告は、LLM 無効のときは「根拠を取得できなかった（S2 の要約を見る）」と出し、Groq に触れない。LLM 有効のときは従来どおり。公開基準・exit コードは変えない。
### Fixed — 引用数の一括取得を共有 S2 pacer に乗せ、失敗した塊を 1 回取り直す（#562）

- `/paper/batch` の引用数取得（R2-36・R2-44）だけが独自の間隔で S2 を呼んでいた。テーマ生成では他の S2 段と同じ pacer（`S2CitationSource.pace()`）を、再試行を含む要求 1 回ごとに通す。S2 の関係取得を切ったとき（`PAPERPILOT_S2_RELATIONS=off`）は従来の独自間隔。
- 429 などで失敗した塊は、30 秒待ってから 1 回だけ取り直す（取り直しの待ちは 1 ビルド 60 秒以下）。テーマ CLI で既定オン、`PAPERPILOT_S2_COUNT_RETRY=off` で無効。ログに `retried=<n> recovered=<m>`。取り直しても取れない塊はこれまで通り OpenAlex の値のままで、キャッシュにも入らない。
- `warn` のない logger を渡すと 429 で TypeError になり、塊が黙って失敗していた点も直した。

### Changed — 要旨のない候補を S2 の要旨で補い、話題の判定にだけ使う（#560）

- OpenAlex に要旨がない候補（Prefix-Tuning、CoOp ほか）は、BFS の「要旨なしは除く」で落ちていた。S2 のキーがあるときだけ、S2 の `/paper/batch` で要旨を取り、題名が一致したものを `_gate_abstract` に入れて話題の判定（入場の絞り込み・話題の範囲・埋め込み）に使う。サイトの要旨・TLDR・キャッシュ・公開ファイルには出ない。取れない・429 のときは今まで通り落とす。

### Fixed — 分野の中心論文が引用数の上限で作り直し時に落ちる（#557）

- BFS の「引用数の上限（seed 最大×2）」から、公開中テーマの中心論文 8 件（InstructGPT、RAG 原論文、FiD、Self-RAG、Speculative Decoding の 3 本、Mamba）を外す。題名の一覧は `data/config/lineage_ceiling_exempt.json`。上限だけを外し、denylist・話題の判定・ほかの絞り込みは今まで通り。基礎文献リストと違い、辺は強制しない。

### Changed — S2 のキーあり間隔を 1.25 秒に（#555）

- API キーの上限は 1 秒に 1 回（全エンドポイント合計）。間隔が 1.0 秒ちょうどだと揺らぎで 429 になるため、余裕を持たせる。

### Changed — regen-themes が theme-on-demand と取得キャッシュを共有（#519）

- 作り直し（regen-themes）も、S2・arXiv HTML などの取得キャッシュを theme-on-demand と同じ key・path で復元して保存する。git に入っている同名ファイルは復元の前に退避して直後に戻すので、作り直しの入力と develop に入る内容は変わらない。

### Fixed — 作り直しで arXiv HTML の強い関係が取得枠の都合で消える（#527）

- 公開中の系譜で arXiv HTML が強い関係を支えた論文の取得を、40 件の枠の中で先に確保する。ほかの論文は、その分を使えない。
- 前回の作り直しで GRAF ← NeRF と Space-time Irradiance Fields ← NeRF が普通の引用に落ちた原因への対策（取れた引用文が develop に残らない点は別途）。

### Security — テーマ依頼 API の悪用で CI と GitHub の枠を使い切られないように（#522）

- サイト全体の依頼の上限を 1 時間 10 件・1 日 40 件にした（これまでは 1 日 100 件だけ）。IPv6 は /64 単位で数え、末尾を変えても 1 時間 5 件の枠は増えない。サイト全体の上限で断った依頼は、その人の 1 時間 5 件の枠を使わない。
- 状況の問い合わせ（`/api/themes/status`）は、run の一覧を 15 秒に 1 回だけ GitHub に聞き、知らない request_id ごとに PAT を使わない。
- テーマ名の先頭は英数字に限る（`-x` のような値で無駄な run が起きない）。

### Changed — 系譜の図をキーボードと検索で辿りやすく（UI/UX 4 周目 第 2 弾、#521）

- Tab はまずカードに止まる（線が止まるのは選んだ論文の線だけ）。カードの間は矢印キーで移動する。NeRF では最初のカードまで Tab 589 回かかっていた。
- 題名・著者で検索すると最初の一致へ画面が動き、「N 件一致（何件目）」と ↑↓・Enter で次の一致へ移れる。一致しないカードは透けない幕で薄くする。
### Fixed — 表示の細かい誤り（UI/UX 4 周目 第 1 弾、#521）

- 題名に残っていた LaTeX（括弧の抜けた `\textDT`・`\mathbbR`、`\varepsilon`、`\not=`、`\"{o}` など）を読める文字にする。全学会で `$`・`\` を含む 350 本のうち、記号が残るのは 12 本（入れ子の括弧など）。
- 要旨の出典行でも題名を整形し、詳細を開いているときは「（一覧では冒頭のみ表示）」を出さない。
- 「この論文を含む監査済みの系譜はまだありません」に言い換え（サイト全体のことに読めないように）。
- 仕組みページの arXiv HTML のリンク切れを直す。
- 系譜のカードで「ECCV (1)」「arXiv (Cornell University)」の括弧書きを外し、トップの「NEURIPS」を「NeurIPS」に。HF のバッジはモデル・データセット・Space が 0 件なら出さない。
### Fixed — 手がかりの語が同じ系統の別の名前にかかる強い関係（R2-71、#505）

- 「mip-NeRF」「(a NeRF variant …)」「NeRF in the Wild の NeRF」「a variant of our own model」「we choose X as the backbone」を引用先への土台と読まないように規則を狭めた。公開中の辺の再生で変わるのは NeRF の誤り 4 件だけ（監査済みテーマは 0 件）。

### Fixed — 改題された学会版が preprint と別の論文として出る（R2-70、#498）

- 共通の ID がない preprint と学会版（例: GNN-RAG の arXiv 版と ACL Findings 版）を、名前・著者・年・arXiv id の有無がそろうときだけ 1 本にまとめ、まとめた組を系譜のメタデータに残す。

### Fixed — S2 の 429 が続く日の打ち切り（R2-69、#487）

- S2 が 3 回続けて応答しなくなったら 10 分間は問い合わせを止め、待ち時間の積み重ねで拡張版が 60 分の上限に達するのを防ぐ。

### Changed — arXiv HTML の引用文を S2 に届かなかった組にも（R2-68、#485）

- S2 が 429 で取れなかった組・S2 に記録がない組でも arXiv HTML の本文の引用文を読み、強い手がかりがあれば強い関係にする。

### Added — 系統の切り替え（R2-67、#483）

- 引用のつながりが別々の系統に分かれるテーマ（State Space Models: 深層 SSM 39 本 / 確率的 SSM 29 本）では、系譜の上で系統を切り替えて表示する。論文は消さず「すべて」も選べる。

### Security — 依存の更新（#481）

- next 15.5.28、zod 4.6.6、vitest 4.1.12、vite 7.3.7、undici 7.30.1（override）、fast-uri 3.1.9。Dependabot の 27 件（critical 1）に対応。

### Fixed — 検索の通信に上限（#429）

- 検索索引の取得は 20 秒、ID ブロックは 10 秒で打ち切り、止まった通信でも「再試行」に戻るようにした。

### Changed — 日本語で 0 件のときの案内（#413）

- 日本語が主体の検索語で 0 件のときは、索引が英語のみで自動翻訳がないことを伝え、英語のキーワードを促す。

### Fixed — 学会監視の観測の時刻逆行（#428）

- 前回より古い観測は、失敗・取得不可・準備完了のどの分岐でも先に拒否する（従来は準備完了の経路だけ）。遅れて届いた古い観測が新しい状態を巻き戻せなくなった。

### Fixed — 検索の候補の取り違え（#424）

- 文字を打つか Escape を押した時点で、進行中の検索を無効にする。遅れて届いた前の文字列の候補が再表示されたり、古い候補が押せたりしなくなった。

### Changed — 曖昧なテーマ名の種の範囲（R2-66、#473）

- 検索シードの多数派の小分野を種の範囲にし、別の分野の調査論文・基礎手法を種から外す。ページに表示中の分野と外した件数を注記。

### Performance — 大きなカタログの初期表示（R2-65、#469）

- 読み込み後の解析・検査・描画をタスクに分け、最初の描画を 12 行にした。手元の TBT は 59〜79ms → 13〜21ms。

### Changed — 本番レビュー 3 周目（#463）

- 要旨の本文と家系図カードの題名・要旨でも LaTeX を読める文字にし、要旨の先頭の「Abstract.」の札を外す。仕組みページの LLM の記述を訂正（#468）。

### Fixed — e2e WebKit が毎回 40 分で打ち切られていた（R2-64、#466）

- テーマの操作テストを標本（監査済み + 最大 + 最新）に限る。描画の smoke は全テーマ。

### Changed — 本番レビュー 2 周目（R2-63、#463）

- 学会カタログと横断検索の題名で、LaTeX（`$^2$` など）を読める文字にする。根拠パネルを閉じると図の線へ戻る。テーマ一覧の「根拠: 論文ごと」を「根拠: 引用文が中心」に。

### Changed — 本番レビュー 1 周目（R2-62、#463）

- 対立の関係を初期状態で表示する。読み方ガイドを図の下に移し、初期状態で閉じる（図の直上に 1 行の要約と「読み方」）。スマホでは 1 枚/行で幅に合わせる。年の幅が極端に広い系譜に注記を出し、依頼フォームのヒントを具体的な語に寄せた。`develop` の e2e / lighthouse は後続の push で取り消さない。

### Fixed — 家系図の上向きの線（R2-61、#461）

- 同じ年の中で、関係のある辺の引用する側を下の行に並べる。引用する側が下でない辺は、向かい合う側面（または上端→下端）でつなぎ、点線で描く。

### Fixed — 家系図の線の重なり（R2-60、#459）

- 起点の論文のカードの背景を不透明にし、線が文字の上に透けないようにした。引用のみの線を細く薄くして下の層に、強い関係と本流を上の層にした。論文をなぞる／選ぶと、その論文につながる線が濃くなり、ほかは薄くなる。

### Changed — 依頼中の進み具合を実測の工程で表示する（R2-59、#457）

- `/api/themes/status` が実行中のジョブから工程（順番待ち・論文収集・自動検査・公開の準備）を返し、画面のバーが見せかけのタイマーではなく実際の工程で進む。経過時間と目安（通常 15〜25 分）を表示し、「最大 50 分」の文言を実測に合わせた。

### Added — 強い関係の正解付き集合と適合率の回帰テスト（R2-58、#455）

- 公開中の強い関係 93 本を手読みして `strong-edge-gold-v1.json` に置き、引用文を現在の規則に通し直すテストを追加した（適合率 0.9 以上、誤りが戻らない）。
- 見つかった誤り 2 型を直した: 「While baselines …」の対比は比較にする／「extended the length of …」は拡張にしない。

### Added — S2 が影響大と判定した引用の辺に印を付けて表示する（R2-57、#444）

- 引用のみの辺のうち、S2 が「影響大かつ方法論」と判定したものを、やや太く濃く描き、ツールチップ・根拠パネル・読み方ガイドで説明する。関係の種類・強い関係の数・公開の基準は変えない。

### Docs — 公開前提の整備（#450）

- README の系譜の説明を現状に合わせた。`CONTRIBUTING.md`、バグ報告・機能提案の Issue テンプレート、非公開の窓口への案内（`config.yml`）を追加した。

### Fixed — 数え方の対比を強い関係にしない（R2-56、#445）

- 「we count all the trainable parameters, unlike LoRA …」のような、数え方・報告の約束事の対比を、手法の対比（contrasts）にしない。

### Fixed — 記法の流用を拡張にしない／拡張版の上限（R2-54、R2-55。R2-53 は取り消し）

- 「we build on the notations of DPO」を拡張にしない（記法・用語の流用）。
- R2-53（著者年の引用群に対する対比を強い関係にしない）は、正解付きの対比と一貫せず、手読みの誤りでもあったので取り消した。
- 拡張版（`expand=true`）の `generate` の上限を 60 分に（最初の実行は 40 分のまま）。

### Fixed — S2 に届かなかった展開を待ってから取り直す（R2-52）

- 展開が S2 の 429 で失敗して作成全体が不完全になる件を、45 秒・90 秒待って 2 回まで取り直して減らす（待ちは 1 回の作成で 8 分まで）。`PAPERPILOT_S2_EXPANSION_RETRY=off` で止められる。

### Changed — 上流の取得結果を実行間で使い回す（R2-51）

- on-demand の実行が、S2 などの生の取得キャッシュを復元・保存する（失敗した実行でも保存）。S2 のキーが取れないため、毎回 429 の待機で始まっていた。

### Fixed — 疎な最初の結果を同じ実行の中で広げて 40 分で打ち切られる（R2-50）

- on-demand の最初の実行に `--defer-sparse-expansion` を付け、疎でも公開できる結果は先に出す。広げるのは `upgrade` ジョブ（30 論文未満または 5 辺未満）。公開の下限を通らない結果だけは、これまでどおり実行内で広げる。

### Changed — 先に出して、あとで広げる／重複で作成全体を落とさない（R2-48、R2-49）

- 深さ 1 で 30 論文未満の分野は、最初の結果を公開してから `expand=true` の実行（深さ 2・種 10・幅 12）で作り直す。同じ実行で作り直すと Diffusion Models が 47.6 分かかった。
- 同じ論文が 2 つの ID で入って辺を持つとき、作成全体が `cannot remap endpoint-bound provenance` で失敗していた。統合で消える ID の辺だけを落として続ける。
- 「we use X as our backbone, which is built on Y」を拡張にしない。

### Fixed — 失敗した依頼を画面に出し、再依頼できる（R2-47）

- `GET /api/themes/status` が休止状態で、失敗・中止した依頼は画面で「生成中」のままだった。GitHub の実行を依頼 ID で探して返すようにした（15 秒の記憶つき）。進行中の記録が失敗した実行を指しているときは、同じ分野の再送信が新しく配信される。

### Fixed — 実験の道具の説明を拡張にしない（R2-46）

- 「Our main experiments were conducted using StableDiffusion, which is a popular variant of latent diffusion models」のように、実験に使った道具の説明に「variant of」が付く文を、拡張ではなく利用にした（first-person の extend / build がある文は除く）。サイトから入力した Diffusion Models の読み取りで見つかった。公開中の強い関係 72 本は変わらない。

### Changed — 分野の依頼は、強い関係が少なくても未監査で公開する（R2-43、2026-10-23 ユーザー承認）

- テーマの公開の下限 `theme_min_lineage_edges` を 3 → 0 に（会議は新設の `conference_min_lineage_edges` = 3 のまま）。強い関係が 3 件未満の未監査の系譜には、ページ上に「判定できたのは n 件だけ」と明記する。
- 依頼の所要時間に合わせた: 生成ジョブの上限 15 → 40 分、Worker の進行中の記録 20 → 50 分、画面の待ち時間 15 → 50 分、文言「最大 50 分」。

### Fixed — 強い関係の誤り 3 型を狭めた（R2-42）

- ICCV 2025・EMNLP 2025 の強い関係 13 本を手で読み、正しいのは 9 本。誤りの型を規則で狭めた: 「extended version of <データセット>」を新しい評価セットの紹介として使用扱い、「build upon high-quality, human-verified tasks from X」のように形容詞が続く対象の使用扱い、「Different from the above baselines, X …」を比較の列挙として対比にしない。公開中の強い関係 71 本を通し直し、変わったのはこの 3 本だけ（監査済みテーマは変化なし）。

### Removed — deep の系譜を廃止（D-R2-41）

- ICLR 2026 の deep の系譜 14 件（`deep-*.json`、`deep-manifest.json`）、`/[conf]/deep/` のページ、deep 用の builder・manifest 生成器・表示コード・テストを消した。品質表（`lineage-quality-v1.json`）から deep の行を除き、スキーマの `kind` は `conference` / `theme` だけにした。旧 URL（`/<conf>/deep/`、`/<conf>/deep.html`）は会議の系譜 `/<conf>/lineage/` へ 301 で転送する。

### Changed — TypeScript への全面移行と「1 プロジェクト = 1 フォルダ」（P5、ブランチ `p5/consolidate`）

- **データを `data/` に集めた（commit B、`dataMove apply`）。** `docs/` の公開 JSON は `data/published/`、`paperpilot/data/` の実行状態は `data/state/`、設定データは `data/config/`、`paperpilot/output/` の収集結果は `data/inputs/` に移した。`packages/core/src/layout` の `LAYOUT_MODE` を `"p5"` にした。workflow は `.github/workflows-p5/` から `.github/workflows/` に移した。
- **workflow は Node の 12 本になった。** `tests`・`data-audit`・`pages`・`pages-release`・`pages-rollback`・`lighthouse`・`collect-weekly`・`collect-daily-watch`・`regen-themes`・`theme-on-demand`・`conference-on-demand`・`legacy-redirects`。`ts-ci.yml`・`publish.yml`・`paper-slides-on-demand.yml` は消した。`tests.yml` は `.codex/` 以外に tracked な `*.py` が無いことも検査する。
- **公開先を Cloudflare Pages に替える準備ができた。** `pages-release.yml` が validate → build → admit → deploy → smoke → record の 6 段 + 記録で exact SHA だけを出し、`pages-rollback.yml` が記録済みのデプロイに戻す。旧 GitHub Pages には `legacy/redirect/` の転送サイトを `legacy-redirects.yml` で出す。Pages のプロジェクト名と公開 origin はまだ仮の値。
- **API は `apps/api`（Hono on Cloudflare Workers）。** KV の `accepting`（受付スイッチ、fail closed）と `origin_allowlist`、`GET /api/health`、Durable Object での回数制限、`DISPATCH_MODE`（`live` / `dry-run`）を持つ。
- **文書を書き直した。** README、`.claude/agents/*`、`.claude/skills/*` を TypeScript だけの構成・`data/` の配置・12 workflow・Cloudflare の公開に合わせた。`docs/migration/safety-contracts.md` の「移植先」列を TS の実配置にし（p4-followups #15）、LLM-18 の記述を今の遮断器の動き（空の応答が続いても遮断する）に直した（#14）。設計書 39 の進捗を更新した。

### Removed

- **Python 一式:** `paperpilot/`（収集・カタログ・家系図・論文スライド・lineage review 道具・テスト）、`pyproject.toml`、`uv.lock`、`.pre-commit-config.yaml` の ruff/mypy、`apps/` と `packages/` のフィクスチャ生成用 `.py`（生成済みの出力は残した）。
- **Docker 一式:** `Dockerfile`、`docker-compose.yml`、`docker/`、`containers/`、`.dockerignore`。
- **旧 Worker と周辺:** `worker/`、ルートの `wrangler.jsonc`、`tools/`、`.github/scripts/`（`promote-generated.sh`・`validate-pages-release.sh` など。Node 版は `apps/pipeline/src/release/`）。
- TS 版を作らなかったもの: 論文スライド（判断待ち 1 の既定案）、unarXive の DuckDB 索引の作成、家系図レビューの取り込み道具（いずれも 2026-10-05 の判断結果）、replay、Google Sheets 連携（判断待ち 7）、SMTP 送信、Stage 3 の embedding（有効にすると記録して続行）。

> このブランチは、P5 切替手順（`docs/migration/p5-plan.md` §6.2 の Phase W と Merge B）が終わるまで `develop` に merge しない。`develop` の本番はまだ `worker/` と Python の workflow で動いている。

### Added

- **Above-the-fold density for catalog and lineage pages (#370).** All ten
  conference pages move to the established compact-hero idiom (breadcrumb +
  title + a one-line mono stat strip + a "詳細" disclosure); the redundant
  first-timer guide is gone, and the first sentence of each lede stays
  visible as a tagline. On a 375×812 viewport the first paper card is now on
  screen (previously zero). Relation icons in the card Relations panel are
  now colour dots carrying the same `--rel-*` tokens as the lineage canvas —
  the first step of the visual-language unification, with hues untouched.
  Tag chips collapse to the top 8 plus a "+N タグ" expander that hands
  keyboard focus to the first revealed chip. Emoji chrome (🌳🗂️📅🏠🔍 and
  the relation icons) is replaced by text and tokens site-wide.

- **Site redesign phase 1 — cross-conference search, global nav, automatic
  asset versioning (#355).** The landing page gained a single search box that
  spans all 10 conferences: `paperpilot/scripts/build_search_index.py` folds
  every `docs/<conf>/papers.json` into `docs/search-index.json` (2,723,015 B
  raw / 759,264 B gzip / 28,300 entries). Entries are `[title, conference]`
  pairs and deliberately carry **no paper id** — `arxiv_id` is empty for
  95.5% of rows, so a `?focus=<id>` permalink would have been broken for the
  large majority; the existing `?q=` parameter is reused instead. A shared
  `<nav class="site-nav">` (探す / テーマ系譜 / 仕組み) now appears on all 17
  pages, and `paperpilot/scripts/sync_asset_versions.py` derives every `?v=`
  from the asset's content hash, with `docs/assets/versions.json` as the
  single source of truth and `--check` failing on divergence or on an
  unversioned reference. No pipeline or data-contract change: `papers.json`
  and `conferences.json` are untouched. Merged as `b01705b` and live.

- **Free-tier conference lineage — ECCV 2024 family tree (#347).**
  `paperpilot/scripts/build_conference_lineage.py` (260 lines, 117 lines of
  tests) resolves Oral titles through OpenAlex and walks
  references/citations to build `docs/<conf>/lineage.json` **without S2 and
  without an LLM** — the path for venues collected via
  OpenReview/CVF/ACL, whose papers carry no `arxiv_id` and therefore cannot
  go through `build_lineage.py`. Ships `docs/eccv-2024/lineage.{json,html}`
  as the first output. Edge relations come from a citation-direction
  successor heuristic, so this is a coverage tier below the LLM-classified
  lineages, not a replacement.

- **Scan-first catalog cards — judge relevance without opening a paper
  (#352).** Every card now shows the abstract as a two-line-clamped dek, the
  query is `<mark>`-highlighted in title and dek, the dek window is anchored
  to the first body match (word-boundary snap, aria-hidden leading "…") so a
  body-only hit is visible without expanding, and the active filter tag is
  highlighted on each card. Escape-then-match-then-wrap keeps the new
  innerHTML sink XSS-safe; links route through `safeHref()` (http(s) only).
  Assets: style.css v82→v83, app.js v81→v82.

- **Family-tree viewer "仕組み" explainer page (#324).**
  `docs/how-it-works/` — an editorial page that explains what the coloured
  lineage edges mean (the six relation types: supersedes / successor /
  extends / ablation / baseline / contrasts) as a specimen list using the
  viewer's actual `--rel-*` edge colours, plus an honest short "how it's
  classified" section. Linked from the landing hero caption.

### Changed

- **Periodic-maintenance audit: four documented safety nets that do not exist
  (#358, #360).** A sweep of README, CLAUDE.md and `docs/design/**` against the
  actual code and workflow files found several claims of automation with no
  implementation behind them. CLAUDE.md described a `develop` PR gate of
  "CI (test / ruff / mypy)" — **no workflow runs any of the three**, so a local
  `uv run pytest` / `ruff check` before merge is the only gate, and a merge to
  `develop` publishes straight to production through `pages.yml`.
  `data-audit.yml` last ran on 2026-06-15 and has not fired since: its path
  filter watches only `docs/iclr-*/lineage.json`, so the ECCV-2024 lineage
  added by #347 has never been audited (#358). `collect-weekly.yml` and
  `collect-daily-watch.yml` were documented as running every Saturday and
  every morning, but #245 removed their `schedule:` keys on 2026-06-04 — the
  catalog is frozen at `generated: 2026-06-28` and `lighthouse.yml` is now the
  only scheduled workflow. `docs/design/07-operations.md` §11 still prints a
  full `.github/workflows/collect.yml` with a daily cron for a file that does
  not exist. All four corrected in the docs.

- **Design book 01–07 flagged as stale (#360).** Those seven files are still
  the v2.1 (2026-04-05) text while the implementation moved on ~4.5 months; a
  measured audit found 33 divergences (16 high). Embedding is MiniLM, not
  SPECTER2; the LLM layer is a four-provider setup defaulting to ollama, not a
  required Claude API; there is no `social` signal (the real one is `follow`,
  at the highest weight 3.5); `stage2_top_n` is 30, not 80; `requirements.txt`
  holds five packages, not the numpy/torch/transformers/anthropic set the doc
  lists. `01-overview.md` is not an overview at all (it is a fragment of §5.6,
  and the real §1/§2 do not exist in the repo) and `04-data.md` is truncated
  mid-section. Content was left untouched — each file gained a staleness
  banner pointing at `09-implementation-status.md` as the single source of
  truth, pending a decision in #360 on whether to freeze, rewrite, or fold the
  design book into the status doc.

- **Paper-count discrepancy retracted.** The long-standing note that
  `conferences.json` (28,300) and `papers.json` (28,310) disagreed by ten was
  wrong: all ten conferences match exactly, and the difference was
  `docs/daily/papers.json`, a non-conference file that
  `build_pages.NON_CONFERENCE` already excludes. The `LLM`-tag figure in
  `10-site-redesign.md` was corrected the same way (28,300 / 10,099).

- **Docs compaction — CLAUDE.md / CHANGELOG.md split into archives
  (2026-08-18).** `CLAUDE.md` had grown to 920 lines / 72KB and is read by
  every agent session; `CHANGELOG.md`'s `[Unreleased]` had accumulated 20
  completed history subsections (686 of its 792 lines). Both are now split
  **losslessly** (md5 of the reconstruction matches the pre-split file):
  the CHANGELOG history moves verbatim to
  `CHANGELOG-archive.md` (removed 2026-10-04; read it at commit `40bb734`) and the implementation
  status chapter moves verbatim to
  [`docs/design/09-implementation-status.md`](docs/design/09-implementation-status.md),
  each leaving a pointer plus a re-measured current-state summary. No prose
  was rewritten or dropped.

- **Finer topic classification + mobile improvements (#349).** Expanded
  `TOPIC_RULES` in `build_summary_csv.py` (~60 regex categories, title +
  abstract match, multi-tag) and regenerated `summary.csv` for all 9
  collected venues. The viewer chips render only each venue's top-18 tags,
  so the larger taxonomy adapts per conference (CV venues surface CV tasks,
  NLP venues surface NLP tasks) without a viewer change.

- **Editorial polish for the result list (#353).** Oral papers get a gold
  left rail plus a warm tint so they read as curated rather than bordered;
  the results line echoes the active query in coral serif-italic (aria-hidden
  — the aria-live region announces only the count, not every keystroke);
  byline drops to `text-body-sm` with a tighter title→byline gap so the dek
  gets its own air; and a short staggered fade-up runs on first paint and
  "show more" only, disabled under `prefers-reduced-motion`. Assets:
  style.css v83→v85, app.js v82→v84.

- **CLAUDE.md gains a frontend (`docs/`) chapter (#351).** The guide was
  thorough on the Python pipeline and nearly silent on the static site where
  most catalog/UX work happens. Adds shared-asset architecture, the
  `summary.csv → papers.json/conferences.json` data flow, the conventions
  (unified asset cache-bust versions, TOPIC_RULES → top-18 chips, mobile and
  a11y rules), the headless screenshot harness (MCP playwright is
  unavailable — no X server), and the per-venue collect→build→scaffold flow
  with its gotchas. Also corrects the dev-tool commands to the actual
  `uv run …` convention.

- **Family-tree viewer frontend redesign (#325, #328–#332).** Editorial pass
  over the theme/conference/deep lineage viewers. Paper cards: polish +
  a11y (citation-heat no longer fights tier/hub/focus border colour, FOCUS
  badge moved to `::after` so it keeps the hover accent line, deep-view
  touch target, trending-pulse reduced-motion guard, emoji `aria-label`s),
  removed the broken deep-view CTA from theme cards (it pointed at the
  conference deep explorer which has no tree for theme papers, #328), and
  replaced the 👑/📈/🔗 status emoji with editorial mono tags HUB / TREND /
  孤立 (#329). Relationship lines: a backbone/branch hierarchy
  (successor/supersedes solid + full weight, extends/etc. thinner + fainter
  + finer dashes) so the descent trunk reads through dense graphs, shared
  across all three viewers via `PP.edgeStyle` in `utils.js` (#330, #331),
  and a fan-out of edge origins across each card's bottom edge via
  `PP.fanOffsets` so children don't all radiate from one point (#332). Hue
  is unchanged (the legend + 仕組み page describe the colours); only
  weight/dash/opacity/geometry move. Cache-bust to v=82.

- **#285 relation-classifier measurement (Gemini).** Measured the #296
  prompt rewrite via the `PAPERPILOT_LLM_PROVIDER=gemini` override (#311),
  NEW(#296) vs OLD prompt on the `supersedes` gold rows (gold set already
  expanded to 54 rows, #295): NEW recall **4/7, precision 1.00** vs OLD
  **0/7** — the rewrite demonstrably moves `supersedes` from 0 to 4 of 7
  (OLD mislabels 6/7 as `successor`). Confirms #296's value. Groq stays the
  production default (a valid key still hits the free-tier 429 cap during a
  full theme run → heuristic fallback, so rotating it has limited effect).
  Full 55-row macro-F1 + an #285 comment remain optional follow-ups. See
  `docs/design/08-lineage-roadmap.md` §判定品質の改善計画.

### Fixed

- **`Face` tag no longer fires on the English verb (#356).** Measured on the
  shipped 28,300-paper catalogue, the old rule tagged 1,322 papers of which
  60.6% were certain verb-only false positives ("methods face the challenge
  of…"). The replacement demands face-domain context: 371 papers remain,
  verb-only rate 1.3%, zero face-domain papers lost. `Recommendation` was
  tightened the same way (165 → 163). All ten conferences were re-tagged
  through the regular pipeline; the only field that changed anywhere is
  `tags` (1,560 papers, proven by full-record comparison).

- **`data-audit` can finally run green (#358).** The auditor now derives each
  conference's minimum focus-paper year from its directory name instead of
  the wall clock (`eccv-2024` no longer fails for containing 2024 papers),
  empty stub lineages report as SKIP instead of FAIL, and the workflow's
  path filter watches `docs/*/lineage.json` — the audit had not fired since
  2026-06-15 because it only watched `docs/iclr-*`.

- **Degenerate rationales are still shipping for ICLR 2026 (#359).** The #297
  guard is in `develop` (`_is_degenerate_rationale` in `build_lineage.py`), but
  it only rejects bad rationales at build time — the already-published
  `docs/iclr-2026/lineage.json` was never regenerated and still carries 45 of
  63 edges (71.4%) with rationales like `"A"`, `"QD"`, `"CMA-ES"`, visible to
  readers as edge tooltips. Every lineage generated after the guard measures
  0.0%, which confirms the diagnosis. Recorded, not fixed: regeneration needs
  an LLM key and `docs/<conf>/lineage.json` may only be written by its build
  script (absolute rules §13/§14). `audit_lineage_quality.py` had been warning
  about this the whole time — nobody saw it because `data-audit.yml` was
  dormant (#358).

- **The repository's only standing test failure is gone (#357).**
  `test_theme_typography_tokens` had failed for a long time and was waved
  through as "pre-existing" — first blamed on a node environment
  dependency, then on leftover work from the #257 token migration. Both
  diagnoses were wrong and the CSS was correct. The real cause was in the
  test's own helper: `extractSelectorBlock()` required `<selector> {` and so
  could not see a selector sitting mid-group behind a comma, silently
  falling through to a later standalone rule that sets only colours — it was
  checking a font-size contract against a block with no font-size. The
  helper now returns every rule whose selector list contains the selector,
  and the contract reads "some rule sets font-size from the token, no rule
  reintroduces the raw literal". `--text-micro: 0.58rem` (introduced by #329
  for the HUB / TREND / 孤立 badges) is now pinned too. Verified with four
  mutations, each of which the test catches. Suite: 1,075 passed / 0 failed.

- **Oral / Highlight marks restored on CVF and ACL venues (#348).** CVF and
  ACL Anthology carry no oral/poster distinction, so re-collecting a venue
  that had previously been collected from arXiv made `write_outputs`
  overwrite the older `oral_summaries_ja.md` and drop Oral to 0. The
  collectors now preserve the arXiv-declared oral overlay
  (`--oral-arxiv-query`), restoring the marks for cvpr-2025, cvpr-2026,
  iccv-2025 and emnlp-2025.

- **Whole-site UI/UX audit pass (#350).** A11y, interaction and consistency
  fixes across all 11 page templates (landing, 10 catalogs, lineage, deep,
  themes, how-it-works).

- **PII removed from the public README.** The worked example in
  `paperpilot/scripts/README.md` embedded a real address; replaced with a
  placeholder.

- **deep viewer no longer silently shows the wrong paper (#327).**
  `deep.html?arxiv=<id>` for an id not in the deep manifest (e.g. a theme
  card's paper) previously fell back to `manifest[0]`, rendering a
  different paper's lineage under the requested id. Now it shows an honest
  "not available" notice + the picker instead of swapping papers.

- **#300 slot-fill heuristic rationale — relation collapse fix.**
  `_derive_relation_heuristic` (`paperpilot/scripts/_lineage_classify.py`)
  previously emitted generic `TEMPLATE_RATIONALES[...]` strings on both
  the intent_map and year_cite branches. When the LLM was unavailable
  (Groq quota exhausted → `None`), `_apply_llm_classification` dropped
  every such edge because the rationale was a member of
  `_TEMPLATE_RATIONALES_SET` — wiping all signal-bearing heuristic edges
  and producing the empty-tree "relation collapse" reported on the family
  tree viewer. The fix generalises the slot-fill pattern already used by
  `_foundational_ancestor_edge`: a new `_slot_fill_rationale(relation,
  parent, child, intent=None)` helper builds a Japanese, paper-specific
  rationale embedding the actual parent/child titles (60-char trimmed)
  plus years plus the signal (S2 intent label or year-cite delta). The
  output is by construction never a `TEMPLATE_RATIONALES` value, so the
  edge survives the LLM-None drop. Invariants preserved: (a) #209
  no-fabrication boundary — no-signal pairs still `return None`, no new
  edges created; (b) #131 template-echo reject set + prompt MUST-NOT
  block stay intact as the LLM-echo backstop. Successor / contrasts
  sentences are hedged ("…と推定") to state the inference basis since
  these are heuristic, not LLM, judgements. Audit's
  `template_rationale_ratio` drops toward zero — the old collapse signal.
  Adds 14 new tests + updates 3 existing tests (902 total pass).

- **#285 prompt rewrite: per-relation definitions + supersedes/ablation
  examples.** `CLASSIFY_SYSTEM_PROMPT` (`paperpilot/llm/base.py`) previously
  listed only the relation enum NAMES with no definitions, so the LLM could
  not tell `supersedes`/`successor`/`extends`/`ablation`/`baseline_only`/
  `contrasts` apart — audit #286 showed `supersedes`=0 / `ablation`=0 across
  452 calls. Added a terse per-relation definition (verbatim from
  docs/design/08-lineage-roadmap.md §関係種別ラベルの定義) plus two few-shot
  examples (the canonical FlashAttention-2 supersedes case + an ablation
  case). Prompt grew 855 → 1,191 chars, still under the 1,200-char Groq TPM
  budget cap. Caveat: the primary measurable target is `supersedes` (7 gold
  records); cross-paper `ablation` is near-absent in real lineages (1 gold
  record) because ablations live within single papers, so its definition +
  example are kept terse rather than over-engineered.

> **過去の履歴** — 完了済みの詳細セクション 20 本（#209 S2-free 移行、CF Worker
> 復活 #233–#238、unarXive Phase J #222、lineage 品質改善 Tier 1 / edge audit、
> #285 prep など）は `CHANGELOG-archive.md` へ一字一句
> そのまま退避した（無損失・md5 検証済み）。同ファイルは 2026-10-04 に整理で削除した。内容は commit `40bb734` で読める。

## [0.1.0] — 2026-04-17

Initial release. Implements all stages of the v2.1 design spec except
SPECTER2 Embedding (a lighter MiniLM alternative is provided instead).

### Added

#### Pipeline
- **Stage 0** — async parallel collection from arXiv, Semantic Scholar,
  OpenAlex (`pipeline/stage_collect.py`).
- **Stage 1** — category / date / exclude-words / seen-ids filter
  (`pipeline/stage_rule_filter.py`).
- **Stage 2** — signal enrichment + weighted scoring + top-N cut
  (`pipeline/stage_metric_score.py`). Signals order enforced so
  GitHubSignal can use keyword_score in its lookup-budget priority.
- **Stage 3** — pluggable embedding similarity with the default
  `MiniLMEncoder` (~80MB `sentence-transformers/all-MiniLM-L6-v2`).
  Skipped unless `embedding.enabled: true`.
  Alternative encoders (SPECTER2, BGE, Cohere) can be slotted in by
  subclassing `AbstractEncoder`.
- **Stage 4** — LLM rerank with JSON-structured evaluations
  (`relevance`, `summary_ja`, `reason`, `tags`). Three backends:
  - `OllamaProvider` — local, free
  - `GeminiProvider` — Google AI Studio free tier
  - `ClaudeProvider` — Anthropic Messages API (spec's primary)

#### Sources
- `ArxivSource` — arXiv `export.arxiv.org` API, version stripped from IDs.
- `S2Source` — Semantic Scholar `/paper/search`, x-api-key header.
- `OpenAlexSource` — `/works` with `primary_location.source` (new field)
  and polite-pool mailto.

#### Signals (all normalized to [0, 100])
- `VenueSignal` — regex on arXiv comment field; Tier 1-3 + Workshop.
  Stress-tested on 60 patterns, 100% detection rate.
- `CitationSignal` — S2 `/paper/batch` (500 IDs/req). Future-date
  publications are clamped to today to avoid velocity inflation.
- `AuthorSignal` — S2 `/author/batch` (1000 IDs/req), h-index / 50.
- `GitHubSignal` — Papers with Code → GitHub Stars, log-scale
  normalization (MAX_STARS = 10000).
- `KeywordSignal` — match_count / 3 × 100, hyphen-insensitive.

#### Exporters
- `CSVExporter`, `JSONExporter` — daily dated files.
- `SlackExporter` — Incoming Webhook, no-op when URL is unset.
- `EmailExporter` — STARTTLS/SMTP, HTML + plain-text multipart.

#### Infrastructure
- `pyproject.toml` with `[dev]` and `[embedding]` optional-deps.
- Ruff (lint + format) and MyPy (strict) configuration.
- Pre-commit hooks (trailing-ws, private-key detection, ruff, mypy).
- `Dockerfile` multi-stage build (builder → runtime), non-root user.
- `docker-compose.yml` for local runs with env-file + volume mounts.
- `.github/workflows/publish.yml` — PyPI trusted-publisher on release.
- `.github/workflows/collect.yml` — daily cron at 22:00 UTC (requires
  PAT with `workflow` scope; tracked in Issue #14).
  Note: collect.yml was never committed; collection later landed as `collect-weekly.yml` / `collect-daily-watch.yml` (5cae27ce), now dispatch-only (#245).

#### CLI
- `python -m paperpilot.collector` — main run.
  - `--days N` / `--keyword ...` / `--full` / `--skip-llm` flags.
- `python -m paperpilot.collector expand-keywords --write` — LLM-driven
  keyword synonym expansion.

#### Project-specific Claude Code configuration
- `CLAUDE.md` with architectural principles and 10 absolute rules.
- `.claude/skills/add-plugin`, `.claude/skills/run-verification`.
- Five specialized sub-agents (source/signal/exporter/test + reviewer).

#### Tests
- **278 tests, 97%+ coverage**.
- Mock-only policy for all external APIs and subprocess calls.
- Venue regex stress test enforcing ≥95% detection rate.

### Fixed (vs. initial review iterations)

- Gemini: API key moved from URL query param to `x-goog-api-key`
  header (security).
- GitHub signal: SSRF + path traversal hardening via strict
  `urlparse`-based repo URL validation.
- OpenAlex: venue now reads the v2 `primary_location.source.display_name`
  first; legacy `host_venue` retained as fallback.
- HTTP utils: added `overall_deadline` (default `timeout * 3`) so
  stacked 429/5xx retries can't burn ~90s.
- Citation velocity: future `publicationDate` is clamped to today.
- Email exporter: `OSError` / `ssl.SSLError` now caught alongside
  `SMTPException`; `quit()` always runs via `contextlib.suppress`.
- Stage 1 filter: papers with empty `categories` (S2 / OpenAlex style)
  now pass through the category filter instead of being silently dropped.
- Signal order: `KeywordSignal` runs before `GitHubSignal` so the
  latter's budget prioritization reflects keyword match.

### Deferred (tracked as open issues)

- #9  venue_cache + OpenReview integration
- #11 Altmetric social signal (paid API friction)
- #12, #14 CI workflows (PAT `workflow` scope blocker)

[Unreleased]: https://github.com/taichiiiiiiii/automatic-paper-search/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/taichiiiiiiii/automatic-paper-search/releases/tag/v0.1.0
