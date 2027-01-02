# 58. 作った本人だけが見られる家系図と、アカウント（#1188）

- 状態: **設計の案**。コード・本番・Cloudflare・GitHub・Google の設定は何も変えていない。実装はオーナーの確認の後。
- 基準: develop `665d71a9`（2027-01-02）。外部の文書は同じ日に読んだ（§15）。
- 前提: 設計 57 §19.9（Cloudflare の経路）・§19.10（先に見せる形）、#1184（非公開化と月 5 ドル）、#1187（使用量の調査）、#570（5 分）、#490（独自ドメイン）。
- 直し: 2027-01-02 のレビュー（M1〜M9）と、同じ日の速さの計画を反映した。
- 印: 【実測】＝記録から測った値、【計算】＝実測に式を当てた値、【推定】＝測っていない見込み。
- **この文書は法的助言ではない。** §6.4 の「要確認」は、人か専門家が確かめる。

## 0. やさしいまとめ

**まだ何も変わっていません。** これは計画です。今のサイトに頼んだテーマは、今も全員に公開されます。ログインができても、すでに公開したテーマと GitHub の履歴は隠れません。

**何が変わるか**

- これから作る家系図は、**作った人だけ**が見られます。全員には公開しません（オーナーの決定、2027-01-02）。
- 作るには Google でログインします。パスワードは預かりません。Google のメールアドレスと名前も保存しません。画面に出す名前は、本人が決めます。
- 作った家系図は「自分の家系図」に残り、1 つずつ消せます。アカウントごと消すこともできます。
- アカウントは「一般の利用者」と「管理者」の 2 種類です。管理者だけが使える管理画面を作ります（§10）。最初の管理者はオーナーです。
- 記録は Cloudflare のデータベース（D1）に置きます（決定済み）。データベースの追加の料金はかからない見込みです。消したデータは、すぐ見えなくなり、復元用の記録からも、およそ 31 日で消えます。同じテーマをほかの方も使っている場合、家系図そのものは残ります（だれの物かという結びつきは消えます）。上限と悪用を防ぐ記録だけは、名前の分からない番号で、もう少し長く残ります（§6.1）。
- 今公開している 22 テーマは見本として、ログインなしで見られるままです。

**良くなること**

- 依頼した人が待つ時間は、ふつうの回で **約 4 分 15 秒**、検査を軽くした後は **約 4 分**になる見込みです。遅い回は 5 分を少し超えます。ほかの方の作成や拡張を待つ時間は含みません。過去の記録からの計算で、まだ測っていません。今の本番で測った 1 件は 5 分 38 秒でした。
- この時間で見えるのは、18〜28 論文の小さい初版です。58〜122 論文の拡張版は、その後に届きます。
- 依頼のたびに GitHub へ記録してサイトを出し直す、複雑な部分が要らなくなります。

**悪くなること**

- みんなが見られるテーマは 22 から自然には増えません。検索から来る人に見せるものも増えません。
- 今は無い**個人の記録**を預かります。漏れたときの責任、問い合わせ、法律の確認が生まれます。
- 混んだとき・失敗したときに GitHub で作り直す予備の道が使えません（テーマ名が外に出るため）。
- 新しく作れる数には上限があります。推奨は、招待の間が全員で月 15 件（費用の上限 6 ドル）、一般公開で月 50 件（同 10 ドル、見込みは約 5.64 ドル）です。時間切れの生成が重なると、費用の上限で、その件数より手前で止まることがあります。1 人 3 件まで使うと、50 件は 16 人ほどで埋まります。上限に達したら、次に開く日を出して断ります。作った家系図は見られます。
- 作る仕組みが壊れると、直るまで新しい家系図は作れません。作ったものは見られます。
- 「本人だけ」は、ほかの利用者に見せないという意味です。**運営者は、技術的には中身を見られます。** 管理画面では、ふだんは件数と状態だけを出し、中身は開けない形にします。

**今すぐ決めてほしいこと**

今のサイトは、依頼されたテーマを今も全員に公開します。アカウントができるまで**新しい依頼の受付を止める**ことを勧めます（§2）。

## 1. 決まったことと、変えないもの

| | 内容 |
|---|---|
| **決定** | 今後作る家系図は、作った本人だけが見られ、その人のアカウントに残る。全体には公開しない |
| **決定** | 公開中の 22 テーマは見本として公開のまま |
| **決定** | アカウントは「一般の利用者」と「管理者」の 2 種類 |
| **決定** | アカウントの作成と、そのまわりの画面を作る（§3） |
| **決定** | データベースは Cloudflare D1。ログインは外部の会社の確認を使って自分たちで作り、パスワードは持たない |
| 変えない | 家系図の作り方、関係の判定、品質の検査の強さ |
| 変えない | LLM を使わないこと、arXiv・Semantic Scholar（S2）への間隔 |
| 変えない | 学会のカタログと学会の系譜（ログインなしで見られる） |

- 前に訪問者が依頼したテーマも、22 の中にあれば公開のまま。依頼した人の記録は無いので、だれの物にもできない。
- 22 テーマの更新（拡張・作り直し・新着）は「新しい家系図」に数えない。

## 2. アカウントができるまでの間

今の本番は、新しい依頼を受け付け、結果を develop に commit して全員に公開する（`/api/health` は `accepting: true`、`theme_route: cloudflare`【実測、2027-01-02】）。§1 の決定と、今の動きが食い違っている。

| | ★ (a) 受付を止める | (b) 公開のまま、はっきり知らせる |
|---|---|---|
| 決定との一致 | 合う。新しい公開テーマは増えない | **合わない**。公開されるテーマが増え続ける |
| 訪問者に見えるもの | 依頼の欄の代わりに「現在、新しいテーマの受付を停止しています。」と出る（今ある表示）。22 テーマは見られる | 今と同じ。送る前に「全員に公開されます」を読む |
| 失うもの | アカウントができるまで、新しい家系図を作れない | 後で「非公開にして」と言われても、git の履歴と公開の実行記録には残る |
| 切り替え | KV の鍵 `accepting` を `false` にする。配備は要らない | 画面の PR を 1 本出す |
| 戻し方 | 同じ鍵を `true` にする | PR を revert する |
| 費用 | 下がる（新しい生成が無い） | 今と同じ |

**推奨は ★ (a)**。git と公開の記録に一度出たものは、確実には取り消せない。止めるのは、鍵を 1 つ戻せば元に戻る。

**(a) の入れ方**（書き込みは、オーナーの承認の後に運用者が行う）

1. `/api/theme-route/state` で、動いている依頼が無いことを見る。**止める前に受け付けた依頼は最後まで進み、公開される。** 動いていれば終わるのを待つか、運用者が止めるかを先に決める。
2. `accepting` を `false` にする。KV は反映に 60 秒以上かかることがある。
3. `/api/health` が `accepting: false` になったことと、サイトの依頼の欄が消えたことを見る。本物の依頼は送らない。
4. もう一度 1 を見る。反映の間に入った依頼があるかもしれないため。

わざと止めている間は、運用者が KV に印 `planned_pause` を書き、毎日の見張りが異常と知らせないようにする（#1204。手順は [p5-runbook](../migration/p5-runbook.md) の「運用: 新しいテーマの受付をわざと止める・再開する」）。サイトは依頼のボタンと欄の代わりに、受付を止めていることとアカウント機能の準備中であることを出す。

止まるのは訪問者の受付だけ。22 テーマの拡張・作り直し・週次の新着は動く。**運用者が GitHub のワークフローを手で起こせば、新しいテーマは今までどおり公開される**ので、止めている間は新しい名前で起こさない。公開済みのテーマ名を依頼欄から探すこともできなくなる（一覧からは開ける）。

**(b) を選ぶ場合**: 入力欄の下には、今も「入力したテーマ名は公開されます」という注記がある。これは名前の話だけなので、(1) 家系図そのものが全員に公開されること、(2) 後から非公開にできないことを、送信ボタンの直前に置き、確認の印を付けないと送れない形にする。

再開は「`accepting` を `true` に戻す」ではない。§11 の最後の切り替え（`on`）で、**ログインした人の非公開の依頼だけ**を開く。

## 3. 読者に見えるもの（画面と文言）

### 3.1 画面の一覧

| 画面 | 場所 | 入れる人 |
|---|---|---|
| ログイン・アカウント作成 | `/login/` | 全員 |
| はじめての確認 | `/welcome/` | Google の確認が済み、まだアカウントが無い人 |
| 自分の家系図 | `/my/` | ログインした人 |
| 家系図を見る・できるのを待つ | `/my/lineage/?id=…`（依頼した時から、できた後まで同じ番号） | 持ち主だけ |
| アカウント | `/account/` | ログインした人 |
| 管理画面 | `/admin/` | 管理者だけ（§10） |

どの画面も、静的なファイルには個人の情報を入れない。中身はログインを確かめた後に取る。

| | スマホ（幅 640px 未満） | PC |
|---|---|---|
| 右上 | ログイン前は「ログイン」。ログイン後は人の形の印 1 つ。押すと下から一覧が出る | 「ログイン」、または表示名。押すと小さな一覧が開く |
| 一覧の中身 | 自分の家系図 / アカウント / ログアウト（管理者だけ「管理画面」） | 同じ |
| ログイン・はじめての確認 | 1 列。ボタンは横幅いっぱい、高さ 44px 以上 | 中央に幅 420px ほどの枠 |
| 自分の家系図 | 1 件ずつ縦のカード。「消す」はカードの「…」の中 | 表（テーマ・作った日・論文の数・状態・操作） |
| アカウント | 節を縦に並べる | 左に見出し、右に中身 |
| 消す確認 | 画面の下から出る。取り消しを上に置く | 中央の窓。最初に選ばれているのは「やめる」 |

キーボードだけで全部使え、状態の変化は読み上げにも伝わる形にする。色だけで状態を表さない。

### 3.2 アカウントを作る・ログイン・ログアウト

**ログイン**（`/login/`）。作成とログインは同じ入口にする。Google のボタンは Google の決まりに沿った見た目を使う。

> **ログイン・アカウント作成**
> 自分だけの家系図を作って、残しておけます。
> ［G Google で続ける］
> はじめての方は、この後にアカウントを作ります。パスワードは要りません。
> Google のアカウントが無い方は、今は家系図を作れません。公開中の 22 テーマは、ログインなしで見られます。

**はじめての確認**（`/welcome/`）。Google から戻っただけではアカウントを作らない。ボタンを押した時に作る。押さずに 10 分たつと使えなくなり、アカウントはできない。確かめの途中の記録は 1 日以内に消す（復元用の記録には、ほかと同じ期間残る）。

> **アカウントを作ります**
> 表示名（あなたの画面にだけ出ます。本名でなくてかまいません）［利用者　　　］ 20 文字まで
> - あなたが作った家系図は、ほかの利用者には見えません。
> - 保存するもの:
>   - Google から受け取る利用者の番号（元に戻せない形に変えます）
>   - 画面に出す表示名
>   - あなたが作った家系図
>   - 何件作ったかの記録
>   - このアカウントの利用を止めることになった場合は、その記録
> - 保存しないもの: メールアドレス、Google に登録した名前と写真、パスワード
> ［　］ プライバシーの説明を読み、同意します
> ［アカウントを作る］　［やめる］

- 2 回目からは、この画面は出ない。もとのページに戻り「ログインしました」と出す。
- 説明文が大きく変わったときは、次のログインで変わった点だけを見せ、もう一度同意をもらう。
- **ログアウト**: 一覧の「ログアウト」を押すとすぐ終わる。「ログアウトしました。Google からはログアウトしていません。共用の端末では、Google からもログアウトしてください。」

### 3.3 自分の家系図

> **自分の家系図**　今月はあと 2 件作れます
> ［新しく作る］
> Neural Architecture Search　2027/2/3 作成・84 論文・できました　［見る］［消す］
> Speech Enhancement　作成中（検査しています）　［取り消す］

**テーマ名は、今は英字・数字・空白・`_`・`-` だけ（2〜80 文字）。** 例も英語にした。日本語での入力は、この設計に含めない別の仕事にする（探す言葉への直し方と、同じテーマの見分け方を決める必要がある）。欄の下に「英語で入れてください（例: Neural Architecture Search）」と出す。

| 場面 | 文言 |
|---|---|
| 送る前 | 「あなただけが見られます。できるまで 4〜6 分ほどかかります。ほかの方の作成や拡張を待つ時間は含みません。個人名などは入力しないでください。」（時間は §8.4 を測り直して決める） |
| 公開中のテーマと同じ | 「このテーマは公開中です。」［見本を見る］（件数は減らない） |
| 同じテーマを持っている | 「すでに作っています。」［見る］ |
| 待つ | 今と同じ段の表示と「このページを閉じても、作成は続きます。」「ふつうは 4〜6 分ほどでできあがります。」。順番待ち以外は、始まった時刻からの目安「あと約 2 分（目安）」を出し、6 分を過ぎたら「もう少しかかっています。」 |
| 作成中にもう 1 件頼んだ | 「今、1 件作っています。できあがってから、次を作れます。」 |
| 途中の版（D-58-27。オーナーの確認待ち） | 「先に見られる途中の版です。引用の文を読んでいます。関係が増えることがあります。」完成すると「完成しました」に変わる。件数は 1 件のまま |
| ほかの人の分を作っている | 「ほかの家系図を作っています。終わりしだい始めます。」［取り消す］ |
| 上限に達した | 次に開く日時を出して断る。文言は §7.2 |
| 見る | 今の家系図の画面に「あなただけに表示しています」の印。出典の表示も同じ |
| 1 つ消す | 「「Speech Enhancement」を消しますか？ 元に戻せません。今月の件数は戻りません。」［やめる］［消す］。作り直しの途中なら、それも一緒に取り消す |
| 作れなかった・取り消した依頼 | 一覧から［消す］ですぐ消せる。放っておいても 24 時間以内に消える。件数は変わらない |

**公開の GitHub へ出る導線を、非公開の画面に置かない。** 今の画面には、テーマ名や論文名を入れた公開の Issue を開くリンクが 3 か所ある: 関係ごとの「誤りを報告」、依頼に失敗した時の「GitHub Issue で送信」、テーマが見つからない時の依頼。非公開の画面では全部出さず、報告は §10.5 の口だけにする。

共有の機能は作らない。リンクを受け取った人には「見つかりません」と出る。本人が書き出したファイルを渡すことは止められない。

### 3.4 アカウントの画面

> **アカウント**
> 表示名　利用者　［変更］
> ログインの方法　Google（2027年2月から）
> 今月の利用　新しく作った家系図 1 / 3 件　次に増える日 3月1日 午前9時
> 持っている家系図　4 / 50 件
> アカウント番号　7K3M-92QD（問い合わせのときに使います）
> ［この端末も含めて、全部の端末でログアウト］　［自分のデータを書き出す］
> **アカウントを消す**　［アカウントを消す…］

- **表示名は本人が決めたもの**（D-58-15 ★）。Google の名前は受け取らない。空なら「利用者」。本人の画面にだけ出す。
- Google のメールは保存しないので、どの Google アカウントかは画面に出せない。「ログインの方法」に「メールアドレスは保存していないため、表示できません」と添える。
- ログインの方法を後から足す・付け替えることは、最初の版ではできない。Google のアカウントを失うと、家系図に戻れない。これも画面に書く。例外は、運営側の鍵の事故のときの結び直し（§4.3）だけ。
- アカウント番号は乱数。ログインには使えない。

**アカウントを消す**（2 段）

1. > **アカウントを消しますか？**
   > 家系図 4 件と、アカウントが消えます。**元に戻せません。** 作成中のものは取り消されます。
   > 復元用の記録からも、およそ 31 日で消えます。作成件数の記録は翌月末に消し、復元用の記録にはさらに最長 30 日残ります。
   > 同じテーマをほかの方も使っている場合、だれの物かという結びつきだけを消し、家系図そのものは残ります。
   > ［先にデータを書き出す］
   > ［やめる］［Google で確かめて進む］
2. 同じ Google アカウントで戻った時だけ、最後の［アカウントを消す］を出す。終わると「アカウントを消しました。ご利用ありがとうございました。」と出し、ログイン前の画面に戻る。

管理者のアカウントは、先に管理者の役を外すまで消せない（§10.2）。「管理者のアカウントは、ここからは消せません。」

### 3.5 空の時と、うまくいかない時

| 場面 | 文言 | 出すボタン |
|---|---|---|
| 家系図が 1 つも無い | 「まだ家系図はありません。気になる研究テーマを入れて、最初の 1 つを作りましょう。以前作ったものが見えないときは、別の Google アカウントでログインしているかもしれません。」 | 新しく作る / 見本を見る |
| 読み込み中 | 「読み込んでいます…」 | — |
| Google の画面でやめた | 「ログインをやめました。」 | もう一度 |
| ログインの確かめに失敗・10 分すぎた | 「ログインを確かめられませんでした。もう一度お試しください。」（理由の詳細は出さない） | もう一度 |
| cookie が止められている | 「ログインには cookie（ブラウザに保存する小さな記録）が必要です。ブラウザの設定で許可してから、もう一度お試しください。」 | もう一度 |
| ログインが切れた | 「ログインの期限が切れました。もう一度ログインしてください。」入力中のテーマ名は、その画面に残す | ログイン |
| 上限に達した（1 人・1 人の依頼の回数・全体・1 日） | §7.2 の文言。次に開く日時を必ず出す | 見本を見る / 自分の家系図へ |
| 作成中のものが多く、費用の取り置きが一時的にいっぱい（`cost_busy`） | §7.2 の「作成中のものが多い」の文言。**次に開く日時は出さない**（作成中のものが終われば空く。「今月はいっぱい」と出すと誤り） | もう一度 / 自分の家系図へ |
| 受付を止めている | 「今は新しい家系図の受付を止めています。作った家系図は見られます。」 | — |
| 作る仕組みが壊れている（数日続くこともある） | 「今は新しい家系図を作れません。直しています。作った家系図は、これまでどおり見られます。あなたの件数は減っていません。」再開の日時は約束しない | 自分の家系図へ |
| 作れなかった | 「家系図を作れませんでした。今月の件数には数えていません。」（戻せる月 3 回を超えた時は「今月の件数に数えました。」）＋理由（論文が十分に見つかりませんでした。もう少し広いテーマ名でお試しください。 / 混み合っている / 検査に通らなかった） | もう一度作る |
| 見つからない・他人のもの | 「この家系図は見つかりません。すでに消したか、リンクが正しくない可能性があります。」（2 つを区別しない） | 自分の家系図へ |
| 権利者の依頼で止めた | 「権利者からの依頼により、表示を止めています。」 | 問い合わせ（GitHub のアカウントが必要です）※ |
| 利用を止められた | 「このアカウントでは、新しい家系図を作れません。作ったものを見ることと、アカウントを消すことはできます。」 | 問い合わせ（GitHub のアカウントが必要です）※ |
| 通信が切れた・サーバーの不調 | 「読み込めませんでした。時間をおいてお試しください。家系図は消えていません。」**空の一覧とは必ず区別する** | もう一度 |
| 表示した後の読み直しに失敗し、自動で読み直している間 | 「最新の状態を読み込めませんでした。自動でもう一度試します。」画面は残す。操作の失敗の文を出している間は出さない | — |
| 表示した後の読み直しに失敗し、自動では読み直さない時 | 「読み込めませんでした。時間をおいてお試しください。家系図は消えていません。」画面は残す。操作の失敗の文を出している間は出さない | もう一度 |
| 持てる数に達した（50 件） | 「持てる家系図は 50 件までです。新しく作るには、不要なものを消してください。」 | ［作る］は押せない |
| テーマ名の形が違う | 「テーマ名は、英字・数字・空白・_・- で、2〜80 文字にしてください。」 | — |
| 操作（消す・取り消す・名前の変更・書き出し・依頼）の結果が分からない | 「完了したか確かめられませんでした。画面を読み込み直して、結果を確かめてください。」 | — |
| ログイン・アカウント作成で通信できない | 「通信できませんでした。電波の状態を確かめて、もう一度お試しください。」 | もう一度 |

※ 問い合わせのメールの窓口ができるまで。

## 4. ログインの方法

| | 外部に払う額 | 長所 | 短所 |
|---|---|---|---|
| ★ **Google（OIDC）を Worker で扱う** | 読んだ文書に料金の記載は無い | 持っている人が多い。標準の仕組み。画面に外部の JS を足さない | Google が使えない国・組織の人は入れない。規約と画面の変更に付き合う |
| GitHub（OAuth） | 同上 | 研究者・開発者には合う | 持たない人が多い。OIDC ではなく、ID を API で 1 回聞く |
| メールのリンク | 月 3,000 通まで込み、超えた分は 1,000 通 $0.35 | 外部のアカウントが要らない | **メールアドレスを預かる**。独自ドメインが先に要る。他人へ送りつける悪用、迷惑メール扱い |
| パスキー | 0 | 外部の会社に頼らない。偽サイトに強い | 端末をなくしたときの復旧に別の方法が要る。ドメインを変えると使えなくなる |
| 外部サービス（Clerk）。**採らない**（D-58-22） | 月 50,000 人（翌日以降に戻った人）まで無料、Pro は月 $25 | 早く作れる。画面が付く | 個人情報を持つ会社が 1 つ増える。外部の JS と CSP の変更 |
| Cloudflare Access | 無料枠は 50 人 | 設定だけで動く | 社内向け。50 人で止まり、独自ドメインが要る |

### 4.1 Google のアカウントが無い人のために、メールでの作成も足すか

| | ★ a. 最初は Google だけ | b. 最初からメールの確認コードも |
|---|---|---|
| 使えない人 | Google のアカウントが無い人・使いたくない人。割合は分からない | ほぼいない |
| 費用 | $0 | 月 3,000 通まで込み、超えた分は 1,000 通 $0.35。ほかに独自ドメイン（オーナーは取得済み、DNS は未設定） |
| 作る手間 | PR 1 本（§11 の 3） | さらに PR 2 本ほど【推定】: 送信・コード・再送の制限と、画面・届かない時の案内。外の作業として DNS の設定と到達の確かめ |
| 預かる情報 | Google の番号のハッシュだけ | メールアドレス。保存をハッシュだけにしても、送る側の記録には残る |
| 増える危険 | 少ない | 他人へ送りつける、コードの総当たり、使い捨てアドレスでの上限くぐり、再割り当てされたアドレスで他人が入る |

**推奨は a（D-58-3）。** 独自ドメインとメールの窓口が動いた後、「Google が無くて使えない」という声があれば b を足す。足すときは次の形にする。

- **リンクではなく 6 桁のコード。** リンクはメールの安全検査が先に開いて使い切ることがあり、別の端末で開くとログインする端末が変わる。コードは 10 分・1 回だけ・5 回間違えたら無効。
- 「コードを送りました」は、アカウントの有無にかかわらず同じ文を出す。1 つの宛先に 1 時間 3 通まで、全体で 1 日 100 通まで。
- 文言: 「メールアドレス」「確認コードを送る」「届いた 6 桁のコードを入れてください」「届かないときは、迷惑メールの箱を見てください。60 秒後に送り直せます。」

### 4.2 Google でのログイン

**Google だけで始める。** 預かる情報が最も少なく、月 5 ドルの外に費用が出ない。表は `provider` の欄を持たせ、後で GitHub やパスキーを足せるようにする。別々の方法で作ったアカウントを、メールアドレスの一致で自動につなげることはしない。

**流れ**（authorization code ＋ PKCE）

1. `GET /api/account/login` が `state`・`nonce`・PKCE の値を作り、D1 に置いて Google へ送る。ブラウザには番号だけを渡す。
2. 戻り先で `state` を照らし、サーバーどうしで code を ID トークンに換える。
3. 署名・`iss`・`aud`・`exp`・`nonce` を確かめ、`sub` を取り出す。Google は、利用者の鍵にメールではなく `sub` を使うよう求めている。
4. `sub` をハッシュにして利用者を探すか作り、新しいセッションを出す。**Google のトークンとメールアドレスは、保存もログ出力もせずに捨てる。**

- 求める範囲は `openid email`。Google の文書は「`openid` に加えて `profile` か `email` を含める」としているので、表示名と写真が来ない方を選ぶ。届いたメールは使わない。
- この範囲は「sensitive」に当たらず、そのための審査は必須ではない。ただし **Google の方針は、自分が所有し確認済みのドメインの home page を求める。`owner` の試験だけ pages.dev で行い、`invite` の前に独自ドメインへ移る。** home page から説明文へのリンクも要る。
- **6 か月使われないクライアントを Google が消すことがある。** 消えると全員が入れなくなる。30 日以内なら戻せる。週 1 回の見張りに「ログインの入口が生きているか」を足す。

**決まり**

1. 途中の状態は D1 の `auth_flows`（番号のハッシュ、目的、結びつくセッション、対象の操作、期限、使用済み）に置き、1 回で使い切る。Google から戻ってから `/welcome/` で押すまでの「確かめ終えた人」、パスキーの問い、5 分だけの操作の許しも、ここに置く。ブラウザには `__Host-pp_flow`（`Secure; HttpOnly; SameSite=Lax; Path=/`、10 分）だけを渡す。
2. PKCE は S256。`redirect_uri` は固定の 1 つで、要求の Host から作らない。戻り先は会社ごとに分ける（`/api/account/callback/google`）。
3. ID トークンは RS256 だけを受け、鍵は Google の discovery の `jwks_uri` から取る。`iss` は `https://accounts.google.com` か `accounts.google.com`、`aud` は自分のクライアントと完全に一致、`exp` と `nonce` を確かめる。
4. 退会の確かめでは、戻った番号が今のセッションの人と同じ時だけ進む。
5. ログインのたびに、その端末の前のセッションを消して新しく出す。
6. Host が正規の 1 つでない要求は、Function と Worker の両方が断る。Pages は配備ごとの古い URL を残すので、そこに古い Function が生きていても使えないようにする。
7. `/api/account/login` と戻り先にも、IP ごとの上限（案: 1 時間 30 回。今の仕組みを使う）を付ける。IP は Function が受け取った値を Worker に渡し、要求のヘッダーの自己申告は使わない。

### 4.3 ハッシュの鍵の版と、結び直し

Google の番号をハッシュにする鍵は、なくすことより**違う鍵に替わること**の方が怖い。全員が「新しい人」に見え、静かに空のアカウントができるため。

- `identities`・`charges`・`blocks` に `key_version` を持つ。鍵の確かめ値を D1（`hash_keys`）に置き、**合わない時はログインとアカウント作成を止める（新しい人として扱わない）。**
- 鍵は版をつけて替えられる。次のログインの時に、残っている全部の版で探し、見つかれば新しい版へ 1 回のまとまりで書き直す（人・件数・停止を一緒に）。アカウントが見つからない時も、`blocks` と `charges` は生きている全部の鍵の版で探す（停止中に退会した人が、鍵の交換ですり抜けないように）。古い鍵は、その版の行が無くなるまで持つ。
- 鍵は 2 か所に、別々に控える（パスワード管理と、紙などのオフライン）。
- **鍵を本当になくした時の結び直し**: セッションは鍵に頼らないので、ログイン中の人はもう一度 Google で確かめれば、新しい鍵で結び直せる。戻れなくなるのは、ログアウトしていた人だけ。
- 結び直しでは、前の番号と同じ人かを照らせない。盗まれたセッションで他人の Google を結べてしまうので、**ふだんは閉じておく**。運用者が鍵の事故と決めた時だけ画面の外で開き、事故より前に作られたセッションだけ、1 人 1 回に限り、記録する。
- 結び直しは、`identities`・`charges`・`blocks` を 1 回のまとまりで新しい番号へ移す。新しい番号がすでに別のアカウントにある時は断る。開けておくのは最長 14 日。管理者のアカウントは対象にせず、画面の外の命令で直す。開いている間、`/welcome/` に「以前のアカウントがある方は、ログイン中の端末で結び直してください。新しく作ると、前の家系図には戻れません」と出す。

## 5. 構成・保存・権限

### 5.1 形

```
ブラウザ ── https://paperpilot.pages.dev（同じ origin）
  │  （`invite` の前に、独自ドメインへ移る）
  ├ 静的なページと 22 テーマ …… 今のまま
  └ /api/account/*・/api/admin/* ── Pages Function（通すだけ）
                        └ service binding → 新しい Worker「accounts」（公開の URL なし）
                             ├ D1: 利用者・セッション・持ち主の表
                             ├ R2: 非公開の結果（読むだけ）
                             └ service binding → 今の Worker の「非公開の生成」の入口
                                  （渡すのは依頼の番号とテーマ名だけ。だれの依頼かは渡さない）
```

**アカウントの Worker を分ける（D-58-5 ★）。** 今の Worker には公開の URL と運用者の口があり、develop への merge のたびに配備される。個人の表をそこにつなぐと、関係のない直しが個人情報に触れうる。代償は、配備するものが 1 つ増えること。

### 5.2 なぜ同じ origin にするか

今はサイトが `pages.dev`、API が `workers.dev` にある。どちらも Public Suffix List に載っていて【実測】、ブラウザには**別のサイト**に見える。

| 案 | 評価 |
|---|---|
| 今の API に cross-site の cookie を付ける | ✕ 第三者 cookie になり、止めるブラウザがある。`SameSite=None` と資格情報つき CORS も要り、守りが弱くなる |
| トークンを localStorage に置く | ✕ 画面に穴が 1 つあれば盗まれる |
| ★ **Pages Function で同じ origin にする** | ○ cookie は第一者。CORS は要らない。独自ドメインが無くても `owner` の試験を始められる |
| 独自ドメイン（#490）＋ Worker の route | ○ だが DNS がまだ無い【実測】。`invite` の前に、ドメインだけ移る |

- Function が動くのは `_routes.json` に書いた `/api/account/*` と `/api/admin/*` だけ。ほかの静的な要求は今までどおり無料で、Function が壊れても見本は見られる。
- 独自ドメインに移ると、全員がログインし直しになり、パスキーも登録し直しになる（`sub` で結ぶので家系図は残る）。だから、ほかの人を招く前に移る。

### 5.3 セッションと cookie

- cookie は `__Host-pp_session`（`Secure; HttpOnly; SameSite=Lax; Path=/`、`Domain` なし）。中身は 256 bit の乱数で、D1 にはその SHA-256 だけを置く。
- 30 日使わなければ切れ、最長 90 日。ログインのたびに新しくする。「全部の端末でログアウト」を付ける。ふつうのセッションが消えると、それに結びつく管理者のセッションと確かめの途中も一緒に消える（表の決まり）。
- 「ログイン中かもしれない」という印だけを localStorage に置く。無い人の画面は `/api/account/*` を 1 回も呼ばない。
- **CSRF**: 状態を変える口は POST・DELETE だけ。`Origin` が本番と完全に一致し、`Sec-Fetch-Site: same-origin`、専用のヘッダーがあることを全部求める。プレビュー（`<hash>.paperpilot.pages.dev`）は本番と「同じサイト」に見えるので、`SameSite` だけには頼らない。プレビューには binding も付けない。

### 5.4 データの置き場所

| 置き場所 | 入れるもの | 理由 |
|---|---|---|
| **D1（決定済み、D-58-20）** | 利用者・セッション・持ち主・依頼・件数・管理者の記録 | 表の結びつきと一括の削除ができる。読み取りの写し（read replication）は使わず、ログアウトと削除をすぐ効かせる |
| R2（新しい非公開バケット） | `lineage.json` など結果のファイル | 大きさに合う。今の 22 件は中央値 約 0.4 MB、最大 約 1.8 MB【実測】。書き・消しはすぐ全体に効く |
| DO（**非公開専用の、新しい台帳**） | 全体の月の件数、見回りの記録。番号だけ | 正確に数える仕組みが作れる。今の台帳とは分ける（下） |
| DO（費用の許し） | Container を起こす全部の仕事の、番号・時間・額 | 1 か所で足さないと上限にならない（§7.2）。テーマ名は持たない |
| KV | 使うか切るかのスイッチだけ | 反映に 60 秒以上かかることがあり、権限の判断には使えない |

表の中身は §5.7。

- **今の台帳を共用しない。** 今の見回りは 5 分ごとに台帳の全部の行を読み、10 分黙った依頼を公開の GitHub へ渡す。GitHub の実行の名前にはテーマ名が入り、公開される。だから、
  - 非公開の依頼は、今の `inflight:`・`request:` の行を使わない。別の DO クラス（または別の名前の DO）に、`private-<uuid>` の番号で置き、テーマ名も slug も鍵にしない。
  - 今の見回り（patrol）・`POST /api/themes`・`/api/themes/status`・`/api/themes/fresh`・`theme-route` の口は、この台帳を読まず、`private-` の番号を断る。
  - 見回りは非公開用を別に作り、できるのは「止める・失敗にする・件数を戻す」だけで、GitHub と Publisher の手を持たない。遮断器と失敗の数も分ける。
  - 作成中の重複は D1 の `requests.theme_key` と `build_id` で見る。DO は番号だけを持つ。
  - 共有するのは、Container の枠が空いているかと、費用の許しだけ。どちらも番号しか持たない。
  - 非公開の道は、公開用のバケット（`PROD_RELEASES_BUCKET`）と develop に**一切書かない**。今の公開の口は、そこしか読まないので、非公開の結果に届かない。
- `subject_hash` は `HMAC-SHA256(秘密の鍵, 発行者 + sub)`。表だけが漏れても Google の ID は読めない。Google の番号は変わらない公開の番号なので、ただのハッシュだと、知っている人の番号で試せてしまう。鍵の扱いは §4.3。
- `results` に利用者の欄は無い。だれの物かを知るのは `lineages`（と、作成中の `requests`）だけ。
- 共有するファイル（`lineage.json` の題名など）には**正規の題名**を書く。別名の表にある名前か、無ければ `theme_key` から作る形。最初に頼んだ人の打ち方は `lineages.title` だけに置き、ほかの持ち主に見せない。生成にも正規の題名を渡す。それで結果が変わらないかは PR 5c で確かめる。

**実装の記録（5b、#1203。入口は閉じたまま）**

- **置き場**: pipeline の Worker に足す予定の、新しい DO のクラス `PrivateLedger`（`apps/api/src/pipeline/private-object.ts`。決まりは `private-ledger.ts`）。今のクラス `QuotaCounter` の別の名前にしなかったのは、あのクラスが本番の Worker にあり、GitHub の鍵・Publisher・今の見回りの隣で、どの名前でも今の台帳の操作を全部受けるから。新しいクラスが使うのは Container の枠と費用の許しだけ。Cloudflare は DO に Worker の設定と鍵を全部渡すので、クラスの側で `PIPELINE` と `COST_PERMIT` の 2 つだけ残して捨てる（手元の workerd で確かめた）。
- **届かない・配備されない**: どの Worker もこのクラスを export せず、どの設定にも migration と binding が無い。だから、何を配備してもクラスは登録されない。**登録は 5c の PR で、それだけを配備する**（手順は runbook「非公開の生成の台帳」）。先に登録すると、使わないうちから前の版へ戻せなくなるため。コードの定数 `PRIVATE_BUILDS_OPEN` も `false`。生成を起動する形はまだ無く（5a の検査の形は #1202 で入れた。つなぐのと保存は 5c）、`start` は必ず断る。
- **持つもの**: 依頼の番号、生成の番号、状態、時刻。テーマ名は `start` を通り抜けるだけで、書かない。終わった行に残るのは、月・使ったか戻したか・理由の符号だけで、時刻と生成の番号は消える（DO の復元用の記録には最長 30 日残る。§6.3）。終わった行は翌月の末の後に消す。

| 状態 | 意味 | 次 |
|---|---|---|
| `reserving` | 件数に入れた。費用の取り置きを聞いている | `waiting`・`ending` |
| `waiting` | 順番を待っている | `turn`・`ending` |
| `turn` | 枠を 2 つ予約した。まだ何も起こしていない | `building`・`waiting`・`ending` |
| `building` | 最初の Container を頼んだ。件数は使った | `ending`（起こせなかったと分かれば `turn`） |
| `ending` | 止める → 枠を返す → 費用を返す。全部が終わるまで見回りが繰り返す | `ended` |
| `ended` | 終わり。もう変わらない | — |

- **件数**は「その月の、開いている行と、使った行の数」。足し引きする数を持たないので、何度戻しても、月をまたいで戻しても、1 回分しか変わらない。月は 15 件、1 日は 10 件。**別に、1 日の試みの数**を持ち、費用の取り置きまで進んだ依頼を 50 件で止める（`day_full`）。取り消しても戻した件数でも減らず、同じ番号の繰り返しは 1 回。管理者の上限がコードの天井を超えていれば断る。
- **見回り**は DO の alarm で 5 分ごと。10 分だれも聞きに来ない依頼、枠を取って 30 分たった依頼、6 時間待った依頼を終わらせる。渡すのは「探す・終わらせる・片づける・古い行を消す」の 4 つだけで、型にも import にも GitHub・Publisher・知らせの手が無い。ログは符号と数だけ。
- **遮断器**は専用。生成の失敗が 3 回続くか、止められない run が 1 時間残ると開く。自動では閉じない。
- **`charges` との突き合わせ**（`apps/accounts` の `Ledger`）: 台帳は 3 つの問いに答える。`known` = 件数を使っている番号、`failed` = 始まった後に台帳が終わらせた番号と理由、`unused` = 何も起こさずに終わった番号。15 分ごとの掃除が、知らない番号の件数を戻し、`failed` の依頼を失敗にし、`spent` なのに `unused` のものを戻す。`spent` を戻すのは台帳に「起こしていない」と書いてある時だけで、台帳が知らない番号は戻さない（台帳を失った時に全員の件数が戻るのを防ぐ）。Container を 1 つでも頼んだ生成は戻らないので、ただで作る手にはならない。見回り 1 回と掃除 1 回で、両方の件数が合う。
- **呼ぶ順番**（5c と 6 が守る）: 受付は D1 → 台帳 `accept`。断られたら D1 で取り下げる。始めるときは `turn` → D1 `startBuild` → 台帳 `start`。`startBuild` が false なら `cancel`。終わりは D1 `finishBuild` → 台帳 `finish`。取り消しは D1 → 台帳 `cancel`。
- **`finish` は拡張の分の取り置きも返す。** 今のままだと、初版の後に始める拡張は `permit_closed` で断られ、§7.2 の「受け付けた拡張は途中で止まらない」を守れない。枠を取って 30 分の上限にも、初版と 30 分の拡張は一緒に入らない。**拡張の PR（8）が、枠は返して取り置きだけを持つ状態（`expanding`）と、その時間の上限を足す。**
- **費用で断る答えは 2 つ。** `cost_busy` = 作成中のものの取り置きが終われば入る。`cost_ceiling` = 終わった分だけで今月はもう入らない。何も使っていない月でも、同時に取り置けるのは 4 件で、5 件目は `cost_busy` になる。断られた番号は終わりなので、もう一度頼むと新しい番号になる。公開の道の答えは `cost_ceiling` のまま。
- **まだ無いもの**: 受付を開く口、起動の形、管理画面、公開の Issue を使わない知らせ、Container と外へ出る通信のログに残るテーマ名の始末（5c）。**CPU と費用の実測も無い。** 拡張の時間の上限は決まっていないので、30 分として取り置いた。5c がそれより長い拡張を起こすと断られる。

### 5.5 読むたびの権限

1. セッションを D1 で確かめる。
2. URL の番号で、`lineages` と `requests` を 1 つの文で引く。どちらにも `user_id = ?` の条件を付ける。答えは、待ち・作成中・作れなかった（理由つき）・取り消した・見られる・止めている、のどれか。**利用者の条件が無い読み方を、利用者の口には 1 つも作らない**（テストで固定）。管理者の例外（§10.5）は別の関数で、許しの行が無ければ読めない。
3. 止める一覧（テーマと、論文・著者。§8.6）の最新と、結果の状態を見る。
4. R2 から読み、sha256 を確かめて返す。R2 の key・署名つき URL・結果の ID は画面に渡さない。

- ID は乱数だが、**守りは ID の難しさではなく 2 の条件**。他人の ID と存在しない ID は、同じ 404・同じ本文にする。
- 非公開の答えは全部 `Cache-Control: private, no-store`・`Vary: Cookie`・`X-Robots-Tag: noindex`・`Cross-Origin-Resource-Policy: same-origin`。**Pages の静的な答えには `Access-Control-Allow-Origin: *` が付いている【実測】ので、Function の答えに付かないことをテストで見る。** Cache API も使わない。
- **「戻る」で前の画面が出ないようにする。** `/my/` などのページ自体は静的で、API の答えの `no-store` は画面の写し（back/forward cache）までは守らない。`pageshow` で写しから戻ったと分かったら、まず中身を消し、セッションを確かめてから描き直す。
- D1 か R2 が読めないときは閉じる（見せない）。

### 5.6 運営者に見えるもの

| 見えるもの | 見られるか | 減らし方 |
|---|---|---|
| テーマ名・家系図の中身 | **見られる**（D1・R2 を開けば） | 管理画面では件数と状態だけ。中身を開くのは §10.5 の例外だけで、記録し、本人にも知らせる。D1・R2 を直接開く操作は画面の記録に残らないので、手順書で同じ決まりにする |
| だれの物か | 乱数の ID とハッシュまで。名前・メールは持っていない | 生成の側には利用者の情報を渡さない |
| ログ | テーマ名・ID・cookie を出さない | §6.3 |

運営者にも読めない暗号化は採らない。サーバーが作って検査するので中身は一度は見え、鍵をなくした人の家系図も戻せなくなる。**画面と説明には「ほかの利用者には見えません」と書き、「だれにも見えません」とは書かない。**

### 5.7 データベース（D1、決定済み）と表

**オーナーの決定（2027-01-02）: Cloudflare D1。**

| | **D1** | Neon（Postgres） | Supabase（Postgres） |
|---|---|---|---|
| 月の費用 | 今の $5 に込み（読み 250 億行・書き 5,000 万行・5 GB） | 無料枠あり。有料は使った分（計算 $0.106/CU 時、保存 $0.35/GB） | 無料枠あり。Pro は $25 から |
| 使わない時の休止 | 読んだ文書に休止の記載は無い | 5 分で止まる。有料なら切れる | 無料は 1 週間使わないと止まる。有料は止まらない |
| 過去に戻す | 30 日。追加の料金なし | 有料。$0.20/GB 月 | Pro は毎日の写しを 7 日。任意の時点に戻すのは 7 日分で月 $100 |
| 管理の手間 | 今の Cloudflare の中だけ | 会社・鍵・請求が 1 つ増える | 同じ |

理由は、**追加の費用が無く、30 日戻せて、個人の情報を持つ会社が増えない**こと。代わりに受け入れる弱さ:

- 1 つの DB は要求を 1 つずつ順に処理し、大きさは 10 GB まで。見込みの量では問題にならない【推定】。
- 読んでから決めて書く、をまたぐ長い取引は作れない。条件つきの 1 文と `batch()`（全部成功か、全部取り消し）で書く。
- 復元は**その場で上書き**。別の DB に写して見比べることは、まだできない。

ログインは、外部の会社（Google）の確認を使って自分たちの側で作る。**パスワードの欄は、どの表にも無い。**

**最初の表**（PR 1）。この SQL は手元の SQLite 3.53 で通し、下の守りが効くことと、レビューで見つかった穴が塞がったことを確かめた。2027-01-02 に、練習用の本物の D1 でも同じテストを通した（§5.8 の「本物の D1 で確かめたこと」）。

```sql
-- 時刻は全部 UTC の秒。ID は 128 bit の乱数（文字）
CREATE TABLE users (
  id               TEXT PRIMARY KEY,
  account_no       TEXT NOT NULL UNIQUE,            -- 問い合わせ用。ログインには使えない
  display_name     TEXT NOT NULL DEFAULT '利用者' CHECK (length(display_name) BETWEEN 1 AND 20),
  role             TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),
  notice_version   INTEGER NOT NULL,                -- 同意した説明文の版
  created_at       INTEGER NOT NULL,
  last_login_month TEXT NOT NULL                    -- '2027-02'
) STRICT, WITHOUT ROWID;                            -- 行の番号を指した REPLACE で、最後の管理者を消されないように

CREATE TABLE hash_keys (                            -- 鍵そのものは置かない
  key_version INTEGER PRIMARY KEY,
  check_value TEXT NOT NULL,                        -- 決まった文を鍵でハッシュした値
  created_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE identities (                           -- ログインの方法。後から足せる
  provider     TEXT NOT NULL,                       -- 'google'
  subject_hash TEXT NOT NULL,                       -- HMAC-SHA256。元の番号は置かない
  key_version  INTEGER NOT NULL REFERENCES hash_keys(key_version),
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (provider, subject_hash)
) STRICT, WITHOUT ROWID;                            -- 行の番号を指した REPLACE で消されないように
CREATE INDEX identities_user ON identities(user_id);

CREATE TABLE sessions (
  token_hash    TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    INTEGER NOT NULL,
  last_seen_day TEXT NOT NULL,
  expires_at    INTEGER NOT NULL
) STRICT;
CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_expiry ON sessions(expires_at);

CREATE TABLE auth_flows (                           -- 確かめの途中。1 回で使い切る
  flow_hash     TEXT PRIMARY KEY,                   -- cookie の番号のハッシュ
  purpose       TEXT NOT NULL CHECK (purpose IN
    ('login','signup','delete','relink','admin_enter','admin_step_up','admin_enroll')),
  session_hash  TEXT REFERENCES sessions(token_hash) ON DELETE CASCADE,
  operation     TEXT,                               -- 確かめ直しが効く、ただ 1 つの操作と相手
  state_hash    TEXT,
  nonce         TEXT,
  pkce_verifier TEXT,
  challenge     TEXT,                               -- パスキー用
  provider      TEXT,                               -- 確かめ終えた人（signup で使う）
  subject_hash  TEXT,
  key_version   INTEGER,
  expires_at    INTEGER NOT NULL,
  used_at       INTEGER,
  CHECK (purpose IN ('login','signup') OR session_hash IS NOT NULL),
  CHECK (purpose <> 'admin_step_up' OR operation IS NOT NULL)
) STRICT;
CREATE INDEX auth_flows_expiry ON auth_flows(expires_at);

CREATE TABLE results (                              -- できた家系図の 1 つの版。だれの物かは書かない
  id            TEXT PRIMARY KEY,
  theme_key     TEXT NOT NULL,
  theme         TEXT NOT NULL,                      -- 正規の題名。本人の入力は書かない
  stage         TEXT NOT NULL CHECK (stage IN ('first','quick','expanded')),
  rules_version TEXT NOT NULL,
  manifest_key  TEXT NOT NULL,                      -- R2 の目録。画面には渡さない
  manifest_sha  TEXT NOT NULL,
  papers        INTEGER NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('ready','stopped')),
  built_at      INTEGER NOT NULL,
  blocks_seen   INTEGER NOT NULL,                   -- 作る時に見た item_blocks の最後の番号
  unowned_since INTEGER DEFAULT (unixepoch())       -- 持ち主が付くまでは「いない」
) STRICT;
CREATE UNIQUE INDEX results_manifest ON results(manifest_key);  -- 2 つの結果が同じファイルを指さない
CREATE INDEX results_reuse ON results(theme_key, rules_version, built_at);
CREATE INDEX results_unowned ON results(unowned_since);

CREATE TABLE result_items (                         -- 削除の依頼から結果を探す
  result_id TEXT NOT NULL REFERENCES results(id) ON DELETE CASCADE,
  item_key  TEXT NOT NULL,                          -- 'paper:…' か 'author:…'
  PRIMARY KEY (result_id, item_key)
) STRICT;
CREATE INDEX result_items_key ON result_items(item_key);

CREATE TABLE item_blocks (                          -- 論文・著者ごとの止める一覧
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  item_key   TEXT NOT NULL,
  scope      TEXT NOT NULL CHECK (scope IN ('all','quote')),  -- 全部か、引用文だけ
  ref        TEXT NOT NULL,                         -- 受付の番号
  created_at INTEGER NOT NULL,
  lifted_at  INTEGER
) STRICT;
CREATE INDEX item_blocks_key ON item_blocks(item_key);

CREATE TABLE lineages (                             -- 持ち主と結果を結ぶ、ただ 1 つの表
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  result_id  TEXT NOT NULL REFERENCES results(id) ON DELETE RESTRICT,
  title      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, result_id)
) STRICT, WITHOUT ROWID;                            -- 行の番号を指した REPLACE で、他人の行を消されないように
CREATE INDEX lineages_result ON lineages(result_id);

CREATE TABLE requests (
  id         TEXT PRIMARY KEY,                      -- charges と台帳の番号。画面には渡さない
  lineage_id TEXT NOT NULL UNIQUE,                  -- 画面の URL の番号。できた家系図の id になる
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  build_id   TEXT,                                  -- 同じ生成を 2 人で待てる
  theme_key  TEXT NOT NULL,
  title      TEXT NOT NULL,
  state      TEXT NOT NULL CHECK (state IN ('waiting','building','failed','cancelled')),
  reason     TEXT,                                  -- 符号だけ
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (lineage_id <> id),                         -- 件数の記録から家系図をたどれないように
  CHECK (build_id IS NULL OR instr(build_id, substr(id, 9)) = 0)  -- 生成の番号からも。9 文字目から = private- の後
) STRICT, WITHOUT ROWID;                            -- lineages と同じ
CREATE UNIQUE INDEX requests_one_open ON requests(user_id) WHERE state IN ('waiting','building');
CREATE INDEX requests_build ON requests(build_id);
CREATE INDEX requests_queue ON requests(state, created_at);

CREATE TABLE charges (                              -- 1 件 1 行。退会しても翌月末まで残す
  id           TEXT PRIMARY KEY,                    -- 依頼の番号
  provider     TEXT NOT NULL,
  subject_hash TEXT NOT NULL,
  key_version  INTEGER NOT NULL,
  month        TEXT NOT NULL,                       -- 数えた月。戻す時もこの月
  kind         TEXT NOT NULL CHECK (kind IN ('build','reuse')),
  state        TEXT NOT NULL CHECK (state IN ('held','spent','refunded','released')),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
) STRICT, WITHOUT ROWID;                            -- 行の順番から、結果との結びつきが分からないように
CREATE INDEX charges_month ON charges(provider, subject_hash, month, kind, state);

CREATE TABLE blocks (                               -- 停止と 1 人の上限は、ここが正。退会しても残す
  provider     TEXT NOT NULL,
  subject_hash TEXT NOT NULL,
  key_version  INTEGER NOT NULL,
  suspended_at INTEGER,
  month_limit  INTEGER CHECK (month_limit >= 0),    -- NULL = 全体の既定。天井はコード
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (provider, subject_hash)
) STRICT, WITHOUT ROWID;                            -- 行の番号を指した REPLACE で、停止を消されないように

CREATE TABLE settings (
  only_row           INTEGER PRIMARY KEY CHECK (only_row = 1),
  accepting          INTEGER NOT NULL DEFAULT 0 CHECK (accepting IN (0,1)),
  month_cap          INTEGER NOT NULL DEFAULT 10 CHECK (month_cap >= 0),      -- 天井はコード
  default_user_limit INTEGER NOT NULL DEFAULT 3 CHECK (default_user_limit >= 0)
) STRICT;
INSERT INTO settings (only_row) VALUES (1);         -- 初めは受付を閉じておく

CREATE TABLE deletions (                            -- 復元の後に当て直すための控え（§5.9）
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  kind      TEXT NOT NULL CHECK (kind IN
    ('user','lineage','role_removed','block_set','result_state','item_block')),
  target_id TEXT NOT NULL,
  value     TEXT,                                   -- 変えた後の値。解除も残る
  at        INTEGER NOT NULL,
  copied_at INTEGER                                 -- R2 に写した時刻
) STRICT;

-- 持ち主がいなくなった結果に印を付け、戻ったら外す
CREATE TRIGGER lineage_gone AFTER DELETE ON lineages
WHEN NOT EXISTS (SELECT 1 FROM lineages WHERE result_id = OLD.result_id)
BEGIN UPDATE results SET unowned_since = unixepoch() WHERE id = OLD.result_id; END;
CREATE TRIGGER lineage_added AFTER INSERT ON lineages
BEGIN UPDATE results SET unowned_since = NULL WHERE id = NEW.result_id; END;

CREATE TRIGGER lineage_moved AFTER UPDATE OF result_id ON lineages WHEN NEW.result_id <> OLD.result_id
BEGIN
  UPDATE results SET unowned_since = NULL WHERE id = NEW.result_id;
  UPDATE results SET unowned_since = unixepoch() WHERE id = OLD.result_id
    AND NOT EXISTS (SELECT 1 FROM lineages WHERE result_id = OLD.result_id);
END;

-- 家系図を、別のアカウントへ移さない
CREATE TRIGGER lineage_owner_fixed BEFORE UPDATE OF id, user_id ON lineages
WHEN NEW.id <> OLD.id OR NEW.user_id <> OLD.user_id
BEGIN SELECT RAISE(ABORT, 'lineage_owner_is_fixed'); END;
CREATE TRIGGER lineage_no_take BEFORE INSERT ON lineages
WHEN EXISTS (SELECT 1 FROM lineages WHERE id = NEW.id AND user_id <> NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'lineage_owner_is_fixed'); END;
-- 同じテーマの依頼が開いている人に、別の番号の家系図を足さない。待つ画面の番号が使えなくなる
CREATE TRIGGER lineage_not_beside_request BEFORE INSERT ON lineages WHEN EXISTS (
  SELECT 1 FROM requests w JOIN results r ON r.id = NEW.result_id
  WHERE w.user_id = NEW.user_id AND w.theme_key = r.theme_key
    AND w.state IN ('waiting','building') AND w.lineage_id <> NEW.id)
BEGIN SELECT RAISE(ABORT, 'request_is_open'); END;

-- 復元の控えは、コードではなく表の決まりで書く。書き忘れが起きない
CREATE TRIGGER log_user_gone AFTER DELETE ON users
BEGIN INSERT INTO deletions(kind, target_id, at) VALUES ('user', OLD.id, unixepoch()); END;
CREATE TRIGGER log_lineage_gone AFTER DELETE ON lineages
BEGIN INSERT INTO deletions(kind, target_id, at) VALUES ('lineage', OLD.id, unixepoch()); END;
CREATE TRIGGER log_role_removed AFTER UPDATE OF role ON users WHEN OLD.role = 'admin' AND NEW.role <> 'admin'
BEGIN INSERT INTO deletions(kind, target_id, at) VALUES ('role_removed', OLD.id, unixepoch()); END;
CREATE TRIGGER log_result_state AFTER UPDATE OF state ON results WHEN NEW.state <> OLD.state
BEGIN INSERT INTO deletions(kind, target_id, value, at) VALUES ('result_state', NEW.id, NEW.state, unixepoch()); END;
CREATE TRIGGER log_block_new AFTER INSERT ON blocks
BEGIN INSERT INTO deletions(kind, target_id, value, at) VALUES ('block_set',
  NEW.provider || ':' || NEW.key_version || ':' || NEW.subject_hash,
  json_object('suspended_at', NEW.suspended_at, 'month_limit', NEW.month_limit), unixepoch()); END;
CREATE TRIGGER log_block_change AFTER UPDATE OF suspended_at, month_limit ON blocks
BEGIN INSERT INTO deletions(kind, target_id, value, at) VALUES ('block_set',
  NEW.provider || ':' || NEW.key_version || ':' || NEW.subject_hash,
  json_object('suspended_at', NEW.suspended_at, 'month_limit', NEW.month_limit), unixepoch()); END;
CREATE TRIGGER log_item_block_new AFTER INSERT ON item_blocks
BEGIN INSERT INTO deletions(kind, target_id, value, at) VALUES ('item_block', NEW.item_key,
  json_object('scope', NEW.scope, 'ref', NEW.ref, 'lifted_at', NEW.lifted_at), unixepoch()); END;
CREATE TRIGGER log_item_block_lift AFTER UPDATE OF lifted_at ON item_blocks
BEGIN INSERT INTO deletions(kind, target_id, value, at) VALUES ('item_block', NEW.item_key,
  json_object('scope', NEW.scope, 'ref', NEW.ref, 'lifted_at', NEW.lifted_at), unixepoch()); END;

-- 退会した日から 12 か月を数え直す。秒を残すと、同じ時に持ち主を失った結果と結びつく
CREATE TRIGGER block_keep AFTER DELETE ON identities
BEGIN UPDATE blocks SET updated_at = unixepoch('now', 'start of day')
  WHERE provider = OLD.provider AND subject_hash = OLD.subject_hash; END;

-- 管理者は、先に役を外さないと消せない。最後の 1 人の役は外せない
CREATE TRIGGER admin_no_delete BEFORE DELETE ON users WHEN OLD.role = 'admin'
BEGIN SELECT RAISE(ABORT, 'admin_cannot_be_deleted'); END;
CREATE TRIGGER admin_keep_one BEFORE UPDATE OF role ON users
WHEN OLD.role = 'admin' AND NEW.role <> 'admin'
 AND (SELECT count(*) FROM users WHERE role = 'admin') <= 1
BEGIN SELECT RAISE(ABORT, 'last_admin'); END;
CREATE TRIGGER admin_no_replace BEFORE INSERT ON users
WHEN EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND (id = NEW.id OR account_no = NEW.account_no))
BEGIN SELECT RAISE(ABORT, 'admin_cannot_be_deleted'); END;
CREATE TRIGGER user_ids_fixed BEFORE UPDATE OF id, account_no ON users
WHEN NEW.id <> OLD.id OR NEW.account_no <> OLD.account_no
BEGIN SELECT RAISE(ABORT, 'user_ids_are_fixed'); END;
-- ログインの方法を、別のアカウントへ付け替えない
CREATE TRIGGER identity_owner_fixed BEFORE UPDATE OF user_id ON identities WHEN NEW.user_id <> OLD.user_id
BEGIN SELECT RAISE(ABORT, 'identity_owner_is_fixed'); END;
-- REPLACE は前の行を黙って消す（recursive_triggers が切れていると DELETE の trigger も動かない）。
-- だから、消される前に動く BEFORE INSERT / BEFORE UPDATE で断る
CREATE TRIGGER identity_no_take BEFORE INSERT ON identities WHEN EXISTS (
  SELECT 1 FROM identities WHERE provider = NEW.provider AND subject_hash = NEW.subject_hash
    AND user_id <> NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'identity_owner_is_fixed'); END;
CREATE TRIGGER identity_no_take_update BEFORE UPDATE OF provider, subject_hash ON identities WHEN EXISTS (
  SELECT 1 FROM identities WHERE provider = NEW.provider AND subject_hash = NEW.subject_hash
    AND user_id <> OLD.user_id)
BEGIN SELECT RAISE(ABORT, 'identity_owner_is_fixed'); END;

-- 管理者は停止できない。停止中の人は管理者にできない
CREATE TRIGGER admin_no_block_new BEFORE INSERT ON blocks WHEN NEW.suspended_at IS NOT NULL AND EXISTS (
  SELECT 1 FROM identities i JOIN users u ON u.id = i.user_id
  WHERE u.role = 'admin' AND i.provider = NEW.provider AND i.subject_hash = NEW.subject_hash)
BEGIN SELECT RAISE(ABORT, 'admin_cannot_be_suspended'); END;
CREATE TRIGGER admin_no_block_change BEFORE UPDATE OF suspended_at ON blocks WHEN NEW.suspended_at IS NOT NULL AND EXISTS (
  SELECT 1 FROM identities i JOIN users u ON u.id = i.user_id
  WHERE u.role = 'admin' AND i.provider = NEW.provider AND i.subject_hash = NEW.subject_hash)
BEGIN SELECT RAISE(ABORT, 'admin_cannot_be_suspended'); END;
CREATE TRIGGER admin_not_from_suspended BEFORE UPDATE OF role ON users WHEN NEW.role = 'admin' AND EXISTS (
  SELECT 1 FROM identities i JOIN blocks b ON b.provider = i.provider AND b.subject_hash = i.subject_hash
  WHERE i.user_id = NEW.id AND b.suspended_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'suspended_cannot_be_admin'); END;
```

**管理の表**（PR 9a）

```sql
CREATE TABLE admin_passkeys (
  credential_id TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key    TEXT NOT NULL,
  sign_count    INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
) STRICT;
CREATE TABLE admin_enroll_codes (                   -- 画面の外で出す 1 回きりの登録コード
  code_hash  TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
) STRICT;
CREATE TABLE admin_sessions (                       -- ふつうのセッションが消えると一緒に消える
  token_hash   TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_used_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
) STRICT;
CREATE TABLE reports (                              -- 本人からの不具合の報告
  id         TEXT PRIMARY KEY,
  lineage_id TEXT NOT NULL REFERENCES lineages(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  closed_at  INTEGER
) STRICT;
CREATE TABLE admin_views (                          -- 中身を開く許し（1 件・30 分）
  id         TEXT PRIMARY KEY,
  admin_id   TEXT NOT NULL,
  result_id  TEXT NOT NULL REFERENCES results(id) ON DELETE CASCADE,
  lineage_id TEXT REFERENCES lineages(id) ON DELETE CASCADE,  -- 不具合の報告の時だけ
  reason     TEXT NOT NULL CHECK (reason IN ('takedown','report')),
  ref        TEXT NOT NULL,
  opened_at  INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK (reason <> 'report' OR lineage_id IS NOT NULL)
) STRICT;
CREATE TABLE admin_audit (                          -- 外部キーは付けない（相手が消えても残す）
  seq    INTEGER PRIMARY KEY AUTOINCREMENT,
  at     INTEGER NOT NULL,
  actor  TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  reason TEXT,
  before TEXT,
  after  TEXT,
  result TEXT NOT NULL CHECK (result IN ('started','ok','refused','failed'))
) STRICT;
CREATE TRIGGER audit_no_update BEFORE UPDATE ON admin_audit
BEGIN SELECT RAISE(ABORT, 'audit_is_append_only'); END;
CREATE TRIGGER audit_keep_year BEFORE DELETE ON admin_audit
WHEN OLD.at > unixepoch() - 366 * 86400
BEGIN SELECT RAISE(ABORT, 'audit_is_append_only'); END;
CREATE TRIGGER audit_no_replace BEFORE INSERT ON admin_audit
WHEN EXISTS (SELECT 1 FROM admin_audit WHERE seq = NEW.seq)
BEGIN SELECT RAISE(ABORT, 'audit_is_append_only'); END;
```

- 退会は `DELETE FROM users` の 1 文で、ログインの方法・セッション・持ち主・依頼・報告が一緒に消える。控え（`deletions`）は表の決まりが書くので、どのコードから消しても漏れない。件数（`charges`）と停止（`blocks`）は `users` と結ばず、残す。
- **件数（`charges`）の決まり**
  - 1 回の `batch()` で、(1) その月の held + spent が上限より少ない時だけ `charges` に入れ、(2) その行がある時だけ `requests` に入れる。同時の 2 つ目は `requests_one_open` で全部取り消される。
  - DO の取り置きも同じ番号で行い、繰り返しても 1 回と数える。
  - 戻すのは `held` からだけ、元の月に対して 1 回だけ。掃除は `requests` の有無ではなく、DO の台帳に同じ番号の生成があるかで決める。台帳が読めない時は何もしない。
  - 翌月末を過ぎても、依頼が開いている間は消さない（月末に始まった生成が長引いた時、できた後の件数の行が無くなるため）。終われば次の掃除で消す。
  - 確定した行の時刻は、月の初めに丸める。行の番号（rowid）も持たない。秒・日・順番が残ると、退会した人の件数と、ほかの人がまだ持つ結果が結びつくため。
  - 失敗で戻した数は `refunded` を数える。`released` は、始まる前に断られた・取り消した分。
- **`requests` は作成中だけの表。** 家系図の番号（`lineage_id`）は依頼の時に乱数で決め、できた時にそのまま `lineages.id` にする。待つ画面と、できた後の画面の URL が同じになる（#1200）。作り直しの依頼は、持っている家系図の番号を使う。前の作り直しの失敗が残っていれば、新しい依頼が置き換える。**件数と台帳の番号（`id`）は別の乱数**で、表の決まりでも同じ値を断る。2 つが並ぶのは `requests` の行の中だけなので、その行が消えると、残る件数から家系図をたどれない。2 つを一緒にログや操作の記録へ書かない。
- **生成の番号（`build_id`）も、依頼の番号から作らない。** ファイルの場所に生成の番号が入ると、退会の後も `charges` からテーマへたどれる。依頼の番号を含む生成の番号は、表が断る（`CHECK`）。ハッシュなどで作り替えた番号や、ファイルの場所そのものは表では見つけられないので、生成の側のテストで見る。
- **家系図の持ち主と番号は、後から変えられない。** `UPDATE` と、他人の番号を使う `INSERT`（`REPLACE`・upsert を含む）を trigger で断る。
- **同じテーマの依頼が開いている人に、別の番号の家系図を足さない。** 足すと、できた時に待つ画面の番号が使えなくなる。trigger が断るので、使い回し（PR 7）は先に依頼の有無を見る。
- できた時は、`results`・`lineages` を書くのと同じ `batch()` で依頼の行を消す。失敗・取り消しの行は、理由を見せるため 24 時間だけ残して消す。本人はその前でも消せる。件数は `charges` にあるので、消しても変わらない。
- **家系図を消す時は、同じ番号の作り直しの依頼も同じ `batch()` で消す。** 残すと、できた時に同じ番号で戻ってしまう。件数の扱いは取り消しと同じ（始まる前なら戻し、始まった後は戻さない）。
- **停止と 1 人の上限（`blocks`）は、ここを正とする。** アカウントがある間は、停止と 1 人の上限を期限で消さない。12 か月を数えるのは、退会した後だけ（長く停止していた人が、消して作り直すと解けるのを防ぐ）。退会の時刻は日の初め（UTC）に丸めて書く。秒が残ると、同じ時に持ち主を失った結果と結びつくため。切り捨てなので、退会から 365 日より後に期限が来ることはない（早くなるのは 1 日未満）。掃除は、同じ番号の `identities` が無い行だけを対象にする。解除され、上限も既定に戻った行は、すぐ消してよい。
- **持ち主のいない結果の掃除**: 1 時間ごと。`results` と持ち主の行は、同じ `batch()` で書く。掃除は、`unowned_since` から 12 時間たった結果だけを消す（24 時間以内の約束は守れる）。先に D1 で、持ち主がいない事を条件に `results` の行を消し、消えた時だけ R2 のファイルを消す。間で落ちた分は、D1 に行が無い R2 のファイルを 1 日 1 回探して消す（作成中の番号と、できて 2 時間以内の物は除く）。
- 結果は書き換えず、版（途中・初版・拡張）ごとに 1 行にする。次の版が合格したら、持ち主の行の指す先を 1 回のまとまりで替え、前の版は掃除の対象になる。拡張は、前の版を指す全部の持ち主の行を替える。本人の作り直しは、その人の行だけを替える。
- `REPLACE` は、消した時の守り（trigger）を通らずに行を置き換える。手元の試しで、`INSERT OR REPLACE` と `UPDATE OR REPLACE` で**最後の管理者が消え、操作の記録も書き換わることを確かめた**ので、断る決まりを足した。コードでも `REPLACE` を使わず、CI で禁止する。
- **ログインの方法も、`REPLACE` で別のアカウントへ移せた**（#1188）。`REPLACE` が消す行では、`recursive_triggers` が切れていると（SQLite の既定）DELETE の trigger が動かない。だから、行が消える前に必ず動く `BEFORE INSERT` と `BEFORE UPDATE` で断る。入れる形（`INSERT OR REPLACE`・`ON CONFLICT DO UPDATE`）と、自分の行のハッシュを他人の値に書き換える形（`UPDATE OR REPLACE`）の両方を塞いだ。行の番号（rowid）を指して他人の行を消す形は、`identities` を `WITHOUT ROWID` にして無くした。同じ形で、他人の家系図と依頼、停止の記録、**最後の管理者**も消せた（#1205 で確かめた。番号が違うので trigger は気づかない）。`lineages`・`requests`・`blocks`・`users` も `WITHOUT ROWID` にした。
- 上限の**天井は表に書かない**（0 以上かだけを見る）。`users` などを作り直さずに天井を変えられるようにするため。天井はコードが見る。

**手元で確かめたこと**（メモリ上の SQLite 3.53.1）

| 見たこと | 結果 |
|---|---|
| 持ち主が一度も付かない結果、版を替えた前の結果、退会の後の結果 | 全部、掃除の対象になる |
| 停止中に退会して、作り直す | 停止と 1 人の上限が残る |
| 同時の 2 つ目、4 件目、上限 0、退会して作り直した後の 4 件目 | 全部断る |
| 同じ件数を 2 回戻す、4 回目の失敗 | 2 回目は効かない。4 回目は戻らない |
| 最後の管理者を外す・消す・止める、`REPLACE` の 3 通り | 全部断る |
| 操作の記録の書き換え・`REPLACE`・1 年未満の削除 | 全部断る |
| 復元で「役を外した」を先に当てる | 断られる。§5.9 の順なら通る |
| 論文の止め | 前の結果は見えず、その文を除いた新しい結果は見える |
| 確かめの途中の番号を、別の目的・別の操作・2 回目・期限の後に使う | 全部断る |

### 5.8 表の変更（migration）

- `apps/accounts/migrations/0001_init.sql` から番号順に置き、D1 の標準の仕組み（`wrangler d1 migrations`）で当てる。当てた記録は D1 の中に残る。一度当てたファイルは直さず、次の番号で直す。
- **足す → コードを替える → 古いものを消す、を別の PR に分ける。** 表の変更を先に当てるので、前のコードが新しい表でも動くことをテストする。コードを戻しても、表は戻さなくてよい。**前のコード × 新しい表、新しいコード × 前の表の両方向**を試す。
- 練習用と本番用の DB を分ける。プレビューには本番の DB をつながない。
- 本番に当てる手順（運用者が、承認の後に）: 1. 練習用に当てて試す → 2. 今の時点の印（bookmark）を控える → 3. 本番に当てる → 4. 件数と決まりを確かめる → 5. Worker を配備する。失敗した 1 本は自動で取り消され、前の番号までが残る。
- **`users` と `lineages` は作り直さない**（欄を足すだけにする）。親の表を捨てると、確認を後回しにする設定でも、子の行まで一緒に消えうる。
- CI で見ること: 空の DB に全部当たる、1 つ前の版のデータに当たる、当て済みのファイルが変わっていない、`DROP TABLE users`・`DROP TABLE lineages`・`REPLACE` が無い。

**実装の控え（PR 1、#1195。未配備）**: 表は §5.7 の SQL のまま、`apps/accounts/migrations/` に 2 本（最初の表・管理の表）で置いた。実装のレビューで、§5.7 に 4 つ足した: `charges` の `WITHOUT ROWID`、`results.manifest_key` の一意、`users` の行の番号と `identities` の持ち主を変えさせない trigger。読み方が分かれた所でどちらを採ったかは、`apps/accounts/README.md` にある。Worker の骨組み・スイッチ・配備の手順は、まだ作っていない。

**#1200 の直し（未配備）**: まだどの D1 にも当てていないので、3 本目を足さずに 0001 を直した。`requests.lineage_id`（一意、`id` と同じ値を断る）、`identities` の `WITHOUT ROWID`、ログインの方法を取らせない trigger 2 つ。レビューの後に、依頼の番号を含む `build_id` を断る決まり、`lineages` の持ち主と番号を変えさせない trigger 2 つ、開いている依頼の横に家系図を足させない trigger、`block_keep` の時刻を日に丸めることを足した。0002 は変えていない。

**#1205 の直しと、本物の D1 で確かめたこと（2027-01-02、練習用だけ。本番用はまだ無い）**

- 0001 を直した: `lineages`・`requests`・`blocks`・`users` を `WITHOUT ROWID` にし、要らなくなった trigger `user_rowid_fixed` を外した。`users` と `lineages` は後から作り直さない決まりなので、当てる前の今しか直せない。**0001 と 0002 は練習用の D1 に当てた。この後は直さず、次の番号で直す。**
- 手元の全部のテストと、表の決まりを 1 つずつ破る表（`CHECK` 22・一意 5・主キー 20・外部キー 15・型）を、本物の D1 でも通した。やり方と実測の数は `docs/migration/p5-runbook.md` の「運用: アカウントの練習用の D1」。

| 見たこと | 本物の D1 |
|---|---|
| 移行を 2 回当てる | 1 回目で 2 本。2 回目は「当てるものは無い」で、表の形も同じ |
| 最後の文が失敗する `batch()`・SQL のファイル・移行 | 前の文も全部取り消される |
| 同じ人の同時の 2 依頼を 10 回、同時の 20 依頼 | 毎回 1 件だけ通る |
| 外部キー・連鎖の削除・`RETURNING`・`unixepoch()` | 手元と同じ。外部キーは切れない |
| `recursive_triggers` の初めの値 | 切（0） |

**手元と違うこと・気をつけること**

- **`PRAGMA` は、その要求が終わっても残り、ほかの全員の要求に効く。** `PRAGMA ignore_check_constraints = ON` を 1 回流すと、全部の `CHECK` が効かなくなった。手元の D1 でも同じ。コードと移行に `PRAGMA` を書かないことをテストで見る。人が手で流した後は、0 に戻っているかを見る。
- `PRAGMA defer_foreign_keys` を使った `batch()` が外部キーを破ると、データは戻るが、DB の実体も作り直される（ほかの処理中の要求も失敗しうる【推定】）。使わない。
- メモリ上の SQLite（`node:sqlite`）だけの違い: `foreign_keys` を切れる、`sqlite_version()`・一時の表・`VACUUM` が使える。手元の D1（workerd）は、調べた範囲では本物と同じ答えだった。
- **時刻を渡す復元は、ずれる。** 詳しくは §5.9。
- 読む行の数は、掃除が家系図の総数だけ読む。込みの 250 億行に対して小さいので、今は直さない。`finishBuild` も総数だけ読んでいた（1,000 件で約 1,500 行）が、変える行だけを主キーで探す形に直した（1 回に 1 つの文しか動かない D1 で、件数が増えるほど待ちが伸びるため）。

**REPLACE の守り（0003_guards.sql、#1205 のレビューの F1。練習用の D1 にはまだ当てていない）**

- 0001 で閉じたのは行の番号の形だけで、主キーや一意の値を指した `INSERT OR REPLACE` では、ふつうの人のアカウント（ログインの方法・家系図・依頼ごと）、他人の依頼、復元の控え、論文の止めをまだ消せた。コードは `REPLACE` を使わず、テストでも禁じているので、これは二重の守り。
- trigger だけを足した（表も行も変えない）。断る言葉は `row_exists`（同じ番号の行がある）、`row_key_is_fixed`（番号は変えられない）、`request_owner_is_fixed`、`charge_is_released`。
- 件数（`charges`）は、番号・ログインの種類・月・種類を変えられない。人のハッシュは、登録済みの新しい鍵の版へ上げる時だけ一緒に変わる。`released` からは動かせないが、`spent` → `released` は通す（何も始まらずに終わったと台帳が答えた時、#1203）。
- 論文の止め（`item_blocks`）は、論文・範囲・受付の番号が同じで効いているものを 1 つだけにする。その間は同じ組の行を足せず、解いた行は変えられない。もう一度止める時は新しい行を足す。控えに行の番号が無いので、2 つあると、片方を解いただけで、復元の後にもう片方も消えるため。書くコードは、足す前に効いている行が無いことを、解く時に `lifted_at IS NULL` を条件に入れる。
- **テストは、表と一意の索引を DB から読んで全部の番号を試す**（行の番号を、`rowid`・`_rowid_`・`oid` の別名も含めて。`recursive_triggers` の切と入の両方）。表や索引を足したら、守りを足すか、残す理由を書かないと落ちる。
- 残した形と理由は `apps/accounts/README.md` の「REPLACE の守り」。

### 5.9 バックアップ・復元と、退会の関係

| 控え | 中身 | 期間 | 何のため |
|---|---|---|---|
| D1 の Time Travel | DB の全部。自動で、切れない | 30 日 | 誤った変更や消し間違いを戻す |
| 週 1 回の書き出し（非公開の R2） | セッション・確かめの途中・登録コードを除く全部 | **27 日**で消す | DB ごと失った時、ほかへ移る時 |
| 退会などの控え（`deletions` の写し） | 種類・乱数の ID・時刻。停止と上限は、人のハッシュと変えた後の値も | 35 日 | 復元の後に、消した人・止めた物を戻さない |
| 操作の記録の写し | §10.6 | 1 年 | 改ざんに気づく |

**退会した人のデータは、いつ本当に消えるか**

1. 退会を押した時: 今の DB から結びつきが消え、だれの画面からも見えなくなる。
2. 24 時間以内: ほかに持ち主のいない家系図を、D1 と R2 から消す。**ほかの人も同じ結果を使っているなら、家系図そのものは残る。**
3. その後 30 日まで: Time Travel と週 1 回の書き出しには残る。**1 人分だけを先に消すことはできない**（Time Travel は切れず、選んで消す口も文書に無い）。この間、運営者は復元すれば戻せてしまうので、退会した人のデータを取り出す目的では使わないと手順書と説明に書く。
4. およそ 31 日の後: 24 時間 ＋ 30 日で、どの控えからも消える。書き出しは期限から実際に消えるまで 24 時間ほどかかることがあるので、27 日にして、この中に収める。
5. 例外は次の 4 つで、どれも名前やテーマ名を含まない。**復元用の記録には、それぞれ消した後さらに最長 30 日残る。**
   - 作成件数の記録: 翌月末まで
   - 退会などの控え: 35 日
   - 利用を止めた・上限を変えた記録: 退会から最長 12 か月
   - 操作の記録: 1 年

**「間違えて退会した」人を戻すことはしない。** 復元は DB 全体にしか効かず、ほかの全員の新しい記録を巻き戻すため。退会の画面に「元に戻せません」と出す理由でもある。

**復元の手順**

1. スイッチ `accounts` と `admin` を `off` にする（書き込みを止める）。**定期の掃除も、8 が終わるまで止める。** 動かしたままだと、戻した DB に無い結果のファイルを `sweepOrphanFiles` が R2 から消し、`previous_bookmark` でやり直した時に、行だけあってファイルが無くなる（掃除はまだ何も呼んでいない。動かす PR で、止める方法を一緒に作る）。今の時点の印を控える。
2. 今の DB から、次を非公開の R2 に写す。読めない時は、最後の写し（`deletions` は 5 分ごと）から後の退会が抜けうる。その時間帯を記録する。
   - まだ写していない `deletions`・操作の記録・今月と前月の `charges`・`blocks`・`settings`・`hash_keys`（版と確かめの値だけ。鍵そのものは入っていない）
   - **今の管理者のアカウント**（`copyAdministrators`: ID・アカウント番号・ログインの方法のハッシュ）。戻した DB には無いことがあり、後からは分からない。**今の DB が読めない時のために、ふだんの写しにも入れる。** **最後に役を変えてから 1 秒以上あけて写す。** 写しと同じ秒か後に役を外された人がいれば `replayRestoreLog` が断り、戻した後では写し直せない。写した時刻（`copied_at`）が無い写しも断る。写しの後に役を付けた人は控えに出ないので、操作の記録の写しで確かめる
   - 写しは全部、戻す時点より新しいものを使う
   - `deletions.seq` と `admin_audit.seq` は、戻すと前の番号からまた始まる。**写しの名前は「復元の世代」と `seq` の 2 つで付け、復元の時に前の世代の写しを消さない。** `seq` だけだと上書きされる。
3. 戻す時点を選び、Time Travel で戻す。
   - **控えた印（bookmark）がある時は、それで戻す。**
   - **印をだれも控えていない時**（思いがけない事故ではこちら）: 事故の直前の時刻 T で `time-travel info --timestamp=T` を呼び、返った印を控える → **その印で**戻す → 行の数・最後の `deletions`・当たっている移行を見る → 違えば、答えの `previous_bookmark` で元に戻し、T を変えてやり直す。返るのは T か、それより前でいちばん近い印なので、何分か前になることがある（#1205 の練習では 2 分以上前だった）。T より後の印は返らない。
   - 戻した後に `d1 migrations list` を見て、**当たっていない移行を先に当てる**。当てた記録も一緒に戻るので、移行より前の印に戻すと、表も前の形になる。
   - 次に、**戻した DB に足りないハッシュの鍵の版を `registerHashKey` で登録する**（今と同じ鍵を、同じ版で）。`hash_keys` の確かめの値が写しと同じか見る。無いまま当て直すと、新しい鍵の下の停止と件数がだれにも結びつかない。`recreateAdministrator`・`replayRestoreLog`・`restoreCharges` は、写しや控えに出る版が無ければ、何も変えずに断る
   - 廃止した鍵も、廃止から 31 日は捨てない。その前の時点に戻すと、古い版の行がまた出てくるため
4. **全員のセッション・確かめの途中・管理者のセッション・パスキー・登録コード・中身を開く許し（`admin_views`）を消す**（ログアウトした端末が戻り、使い終わった登録コードがまた使えるようになるため）。5 の `replayRestoreLog` が、同じまとまりの最初に消す。
5. 控えを当て直す。まず、今の管理者のアカウントが無ければ `recreateAdministrator` で作り直す（役はまだ付かない）。次に `replayRestoreLog` を 1 回呼ぶ。全部が 1 つのまとまりで、途中で失敗したら何も変わらず、2 回流しても同じ結果になる。**順番は次のとおり。**
   1. 停止と上限を、**最後の値に**する。ただし、戻した DB で管理者の役を持つ人の停止は、後に回す
   2. 今の管理者に役を付ける
   3. ほかの全員から管理者の役を外す
   4. 後に回した停止を当てる
   5. 1 件の削除（`lineages.id` と `requests.lineage_id` の両方。戻した時点では、まだ依頼だったことがあるため）と退会。前のアカウントがログインの方法を持っていたら、退会で空いた後に今の管理者へ付ける
   6. 結果の停止と再開、論文の止めも、最後の値にする。論文の止めは、論文・範囲・受付の番号の組ごとに見る（1 本の論文に依頼が 2 件あると、片方を解いても、もう片方は残る）
   7. `settings`（受付・月の上限・1 人の上限）を写しの値にする。控えには残らないので、写しが無いと、閉じた受付が開いた状態に戻っても気づけない

   役が変わった人は、1 人ずつ操作の記録に残る（アカウント番号・前・後）。

   控えを古い順にそのまま当てると、止まる場合が 2 つある: 今の管理者が、役を持つ前に停止と再開をされていた時（`admin_cannot_be_suspended`）と、戻した時点で停止中だった時（`suspended_cannot_be_admin`）。先に前の管理者の役を外すと `last_admin` で止まる。
   `blocks` の写しも渡す。渡さないと、退会した人の停止の記録の「12 か月」が、復元した日から数え直しになる。日付は写しの値をそのまま使う（戻した時点の方が古くても）。
6. `charges` は写しを正として、`restoreCharges` で戻す。**ある行を `UPDATE` してから、無い行だけを `INSERT` する。** `INSERT … ON CONFLICT DO UPDATE` は使えない（REPLACE の守りが `row_exists` で断る）。写しが取れなかった時、だれの件数かは台帳からは分からないので、1 人の件数は少なく数えることがある。**全体の件数と費用は DO にあるので、そちらの上限は緩まない。** 件数を戻した後、`held` の件数を持たない、開いたままの依頼を消す。戻した時点の後に取り消した依頼などで、残すと、その人は「作成中」のまま次を頼めず、取り消しで全体の件数を 2 回戻しうる。消した後、同じ条件の行が 0 件であることを確かめる。

   ```sql
   DELETE FROM requests WHERE state IN ('waiting','building')
     AND NOT EXISTS (SELECT 1 FROM charges c WHERE c.id = requests.id AND c.state = 'held');
   ```

7. R2 に無い結果を指す行を探し、「もう一度作れます」の状態にする。
8. `replayRestoreLog` の答えが全部 0 であること（戻った人・戻った家系図・足りない管理者・余分な管理者・ログインできない管理者・違う停止と止め・違う `settings`・残ったセッションなど）を確かめる。開ける前に `settings` を写しともう一度比べ、掃除を戻す。**開けた後に `replayRestoreLog` をもう一度流さない**（全員がログアウトし、その後の停止と役が前に戻る）。**`restoreCharges` も流さない**（表が断るのは、戻し済みの件数をまた使うことだけ。ほかの状態は、古い写しの値に戻ってしまう）。パスキーを登録し直し、`owner` → 前の段 の順に開く。`admin` は最後。

`invite` の前に練習用の DB で 1 回、その後は半年に 1 回練習する。2027-01-02 に、見本の 5 人で 3・4（パスキーは空）・5 を 1 回通した: 戻した後の当て直しで、退会・1 件の削除・役・停止・解除が、戻す前と同じになった。先に前の管理者の役を外すと `last_admin` で止まることも見た。1・2・6〜8 の、スイッチ・R2 の写し・件数の部分はまだ練習していない。**5 の順番はその後に直した**（レビューの F2）。直した順番は、止まる 2 つの場合と、役を外した後に停止した前の管理者を含めて、手元の 2 つの DB（メモリ上と workerd）でテストした。本物の Time Travel の後ではまだ試していない。これを呼ぶ命令も、まだ無い（`src/operator/restore.ts` は関数だけ）。

### 5.10 書き出し

**DB の書き出し**（D-58-21 ★ Worker が自分で書く）

| 案 | 評価 |
|---|---|
| ★ a. アカウントの Worker が、全部の表を 1 回の `batch()` で読み、JSON Lines で R2 に書く | 新しい鍵が要らない。セッションと確かめの途中を除ける。1 回の答えは 50 MB までなので、増えたら分ける |
| b. D1 の書き出し API を定期に呼ぶ | 標準の SQL の形。ただし DB を**編集できる**鍵を置くことになり、書き出しの間はほかの要求が止まる |

- 書き出しには、表の版・行の数・sha256 を付ける。月 1 回、空の SQLite に読み込んで数が合うかを自動で見る（答えは数だけ）。
- 置き場は専用の非公開バケット。画面からは取れない。運用者の端末に落としたものは、使った後に消す。
- ほかの DB へ移る時は、`wrangler d1 export` で SQL を 1 回取る。受付を止めてから行う。表は素直な形なので Postgres にも移せるが、trigger と一部の関数は書き直しになる。

**本人の書き出し**: アカウントの画面に［自分のデータを書き出す］を置く。表示名・ログインの方法・依頼・家系図の一覧と中身を 1 つのファイルにする。開示の求めの大半にもこれで答えられる見込み（§6.4 で確認）。出典とライセンスもファイルに入れる（§8.6）。退会の確認の画面にも同じボタンを出す。

## 6. 個人情報

### 6.1 持つもの・持たないもの

| 持つ | 目的 | 消える時 |
|---|---|---|
| Google の ID のハッシュ | 同じ人だと分かるため | アカウントの削除 |
| 本人が決めた表示名 | 本人の画面に出すため | 本人の変更かアカウントの削除 |
| 役 | 管理のため | アカウントの削除 |
| 利用の停止・1 人の上限（元に戻せない番号と結ぶ） | 悪用の防止。消して作り直すと解けるのを防ぐ | アカウントがある間は期限で消さない。解除され、上限も既定に戻れば消す。**アカウントを消しても、退会から最長 12 か月残す** |
| 作成中の依頼（テーマ名を含む） | 作る・待つ画面に出すため | できた時。失敗・取り消しは 24 時間以内（本人はすぐ消せる） |
| ログインの確かめの途中（番号のハッシュ） | すり替えの防止 | 10 分で無効、1 日以内に消す |
| 管理者の操作の記録（相手はアカウント番号だけ） | 不正な操作を見つけるため | 1 年 |
| 家系図の一覧とテーマ名 | 本人に見せるため | 1 件の削除かアカウントの削除。持ち主がいなくなった結果は 24 時間以内 |
| セッションのハッシュと日付 | ログインを保つため | ログアウト、期限切れの翌日 |
| 作成件数（1 件 1 行、テーマ名なし） | 上限と悪用の防止 | 翌月末（作成中の分は、終わるまで）。**アカウントを消しても残す**（消して作り直すと上限をくぐれるため） |
| IP アドレス | 連打の防止 | 今と同じ約 1 時間 |

「消える時」は今の DB から消える時。復元用の記録には、その後さらに最長 30 日残る（§5.9）。

**持たない**: Google の名前・メールアドレス・写真、Google のトークン、閲覧の履歴、広告や解析の記録。

メールを持たない代償は 2 つ。できあがりの通知を送れない。**漏えいが起きても、1 人ずつ連絡できない**（サイトとログイン後の画面で知らせるしかない）。説明文にもそう書く。

### 6.2 保存の期間と削除

- 1 件の削除: `lineages` の行と、同じ番号の作り直しの依頼を消す。その瞬間から読めない。残るのは、テーマ名の無い件数（`charges`）と、家系図の番号だけの控え（`deletions`、35 日）。この 2 つに共通の番号は無い。
- アカウントの削除: 直前にもう一度 Google で確かめ、利用者・セッション・持ち主・依頼を 1 回のまとまりで消す。作成中の依頼は、できても誰にも結びつかない。
- **結果: 持ち主が 0 人になったら 24 時間以内に、D1 と R2 から消す**（D-58-11 ★）。ほかの持ち主がいる結果は残る。テーマ名に個人の情報があるという申し出なら、すぐ消す。
- 長く使われないアカウント: 24 か月ログインが無ければ消す。メールで予告できないので、ログイン画面と説明に書く。
- **消した行も、その後 30 日は復元用の記録に残る。** D1 の Time Travel は常に動き、切れない。24 時間と合わせて、説明には「およそ 31 日」と書く。復元した時に消した人を戻さない手順は §5.9。
- 利用を止めたアカウントを消した場合、止めた記録だけを、元に戻せない番号で最長 12 か月残す。

### 6.3 ログ

- アカウントの Worker は `invocation_logs: false`。残すのは、口の種類・結果の番号・かかった時間だけ。テーマ名・利用者 ID・家系図 ID・cookie・Google の答えは出さない。
- 非公開のテーマ名が残りうる所と、どうするか（§11 の PR 5b・5c）:

| 所 | 今 | 非公開では |
|---|---|---|
| 依頼の台帳（DO） | 終わると `theme` は消えるが、slug が鍵にある | 専用の台帳に番号だけ |
| pipeline の組の台帳（DO） | テーマ名を 7 日持つ | 番号だけ。テーマ名は起動の時に渡すだけで、書かない |
| DO の復元用の記録 | 30 日 | 上の 2 つに書かなければ、テーマ名は残らない。**依頼の番号と生成の番号の組は残る**: 作っている間だけ専用の台帳の行にあり、終わると消すが、復元用の記録には最長 30 日残る。件数（`charges`）のハッシュから生成の番号をたどれるのは、この間に台帳を復元した時だけ |
| Workflow の入力 | 既定で 7 日残る | 番号だけを渡す。要る時は、終わったらその記録を消す |
| Container の起動の引数・出力 | 引数にテーマ名がある | 起動に要る間だけ持ち、終わったら消す。出力には符号だけ |
| 影のバケットの候補 | 残る | 非公開のバケットの作業用の場所に置き、終わったら消す。残りは 24 時間で消す |
| Workers Logs | 最長 7 日 | テーマ名を出さない |

  起動に要る間だけ持ち、終わったら消すのを原則にする。やむを得ず DO に書いた所は、消した後も最長 30 日残るので、一覧に足して説明の期間を超えないことを確かめる。
- `alert.yml` は公開の Issue に書く。今の遮断器の知らせは理由の符号と番号だけで、テーマ名を含まない（コードで確認）。非公開の依頼でも同じ形を守る。
- **テーマ名は、論文を探すために OpenAlex・Semantic Scholar・arXiv などに送られる。** だれの依頼かは送らないが、名前そのものは外に出る。説明に書く。

### 6.4 法律と規約で確かめること

公式の資料にある内容と、人が判断することを分ける。

| 点 | 資料にあること | 要確認 |
|---|---|---|
| 事業者に当たるか | 「事業」は営利・非営利を問わず、人数の多さも問わない。個人でも当たりうる（通則ガイドライン 2-5、Q&A 1-50・1-54） | このサイトが当たるか。**当たる前提で準備する** |
| 利用目的 | 公表か通知が要る（法 21 条） | 説明の文面 |
| **運営者の氏名と住所** | 保有個人データについて「氏名又は名称及び住所」などを本人の知り得る状態に置く。求めに応じて遅れずに答える形でもよい（法 32 条 1 項） | **今は名前を出していない。** 問い合わせに答える形にするか、どこまで載せるか。オーナーと専門家が決める |
| 開示・訂正・利用停止 | 請求に応じる手続きが要る（法 33〜37 条） | 名前を持たない中での本人確認。ログインした状態での申し出で足りるか |
| 安全管理・漏えいの報告 | 安全管理（法 23 条）、報告と本人への通知（法 26 条） | どの漏えいが報告の対象か、だれがいつ出すか |
| Cloudflare に置くこと | 提供や委託に当たるかは、事業者がそのデータを「取り扱うこととなっている」かで決まる（Q&A 7-53）。当たらない場合も安全管理は自分で行う（同 7-54） | Cloudflare の契約での位置づけ。外国にある事業者としての説明（法 28 条、外国提供ガイドライン） |
| cookie と外部送信 | 外部送信の決まりは電気通信事業法 27 条の 12。役務に必要な送信や、本人の識別のためにその事業者へ返す ID は対象外とする解説がある | このサイトが対象の役務か、届出が要るか |
| 2026 年の法改正 | 2026-07-17 に公布。一部を除き 2 年以内に施行。16 歳未満の扱いなどが変わるという解説がある | 施行の時期と、年齢の条件を付けるか |
| 海外の利用者 | 調べていない | EU などの決まりが及ぶか |

### 6.5 説明文の案

「仕組み」のプライバシーの節を、次の内容で書き直す（公開は専門家か人の確認の後）。

> **ログインと家系図について**
> - Google でログインすると、Google から受け取る番号を、元に戻せない形に変えて保存します。同じ方だと確かめること、件数の上限を守ること、悪用を防ぐことだけに使います。Google のメールアドレス・名前・写真と、パスワードは保存しません。画面に出す表示名は、ご自分で決められます。
> - 作った家系図とテーマ名は、あなたのアカウントに結びつけて保存します。ほかの利用者には見えません。**管理者がふだん見るのは、件数と状態だけです。** 権利者などからの削除の依頼、またはあなたからの不具合の報告を調べるときに限り、管理者が家系図の中身を開くことがあります。開いたときは理由と日時を記録し、あなたの画面にもお知らせします。法令で求められた場合は、それに従います。
> - 論文を探すため、テーマ名を OpenAlex・Semantic Scholar・arXiv などに送ります。だれの依頼かは送りません。個人名などは入力しないでください。
> - 同じテーマの結果があるときは、作り直さずに使うことがあります。だれが頼んだかは表示しません。すぐに表示されたときは、以前にだれかが同じテーマを作ったことが分かります。だれかは表示しませんが、利用者が少ないうちは推測できる場合があります。作成を待つ表示や、作成日が古いことからも、ほかの方の利用が分かる場合があります。
> - 家系図とアカウントは、いつでも消せます。消すとすぐ見えなくなり、復元用の記録からも、その後およそ 31 日で消えます。同じテーマをほかの方も使っている場合、だれの物かという結びつきだけを消し、家系図そのものは残ります。
> - 次の記録は、名前やテーマ名を含まない番号だけで、消した後も残します。作成件数の記録は翌月末に消します。利用を止めた・件数の上限を変えたアカウントを消した場合、その記録だけを、元に戻せない番号で最長 12 か月残します。管理者がアカウントに行った操作の記録は 1 年残します。ここに書いた記録は、どれも消した後、復元用の記録にさらに最長 30 日残ります。
> - 24 か月ログインが無いアカウントは消します。
> - メールアドレスを持っていないため、漏えいなどが起きても、お一人ずつにはご連絡できません。サイトとログイン後の画面でお知らせします。
> - ログインを保つために cookie を使います。広告や解析には使いません。
> - データは Cloudflare（米国の会社）に保存します。運営者の情報、開示や訂正の請求、苦情は（窓口）へご連絡ください。

今の文の「Cookie は使っていません」「テーマ名は GitHub の公開リポジトリに残ります」は、`invite` を始める前に直す（§11 の 10a）。**非公開の窓口は今、公開リポジトリの機能を使っている。リポジトリを非公開にすると外の人が開けなくなる見込みなので、メールの窓口を先に作る。**

## 7. 使い回し・上限・費用

### 7.1 同じテーマの使い回し（D-58-8 ★）

- 同じテーマ（今の slug の規則と別名の表で同じになるもの）・同じ生成の規則・90 日以内で、**今だれかが持っている**結果があれば（持ち主のいない結果は 24 時間以内に消えるため）、新しい持ち主の行を足すだけにする。数秒で見られ、全体の件数は減らない。
- 結果は書き換えない。作り直しは新しい結果を作り、ほかの人の画面は変わらない。90 日を過ぎた結果には日付と「新しく作り直す」を出し、作り直しは 1 件に数える。
- 同じテーマを 2 人が同時に頼んだら、生成は 1 回で、両方に届く。途中の版は使い回さない。
- **避けられない漏れ**: すぐにできあがる、途中から加わって早く終わる、作成日が古い、「ほかの家系図を作っています」と出る、のどれからも、ほかの人の利用が分かる。だれかは出さない。利用者が少ないうちは、知り合いなら推測できることがある。わざと遅らせれば隠せるが、全員を待たせるので採らず、説明に書く（§6.5）。探りを減らすため、使い回しにも 1 人 月 30 件の上限を置く。

### 7.2 上限（3 つ。設けることは決定済み、D-58-23）

| 上限 | 値 | 変えられる人 | コードの天井 |
|---|---|---|---|
| **1. 1 人の 1 か月** | ★ 新しい家系図 3 件（D-58-9） | 管理者（全員の既定・1 人ずつ） | 10 件 |
| **2. 全体の 1 か月** | `owner` は 10 件、**`invite` は ★ 15 件、一般公開は ★ 50 件**（D-58-24・25） | 管理者（天井まで） | その段の値と同じ（15 → 50） |
| **3. 1 か月の費用** | **`invite` までは ★ $6.00、一般公開は ★ $10.00**（プランの $5 を含む。同じ組） | 画面からは変えられない。PR だけ | 同じ値 |

2 と 3 は**必ず組で変える**。コードに「15 件・$6」「50 件・$10」の組を置き、1 か月測った後に PR で次の組へ移す。ほかに、全体で 1 日 10 件・同時 1 件、1 人の同時 1 件、1 人が持てる数 50 件、今の IP ごとの連打の上限も残す。

**全体の件数と費用**（月の合計、プランの $5 を含む。#1187 の 1〜3 を入れた後。拡張と定期の仕事を含む）【計算】

| 全体の件数 | 3 件使い切る人なら | 見込み | **止める仕組みの数え方** | #1187 を入れない場合 |
|--:|--:|--:|--:|--:|
| 10 | 3 人 | $5.00 | $5.04 | $5.37 |
| ★ **15**（`invite`） | 5 人 | **$5.00** | $5.14 | $5.60 |
| 20 | 6 人 | $5.05 | $5.27 | $5.84 |
| 30 | 10 人 | $5.17 | $5.53 | $6.35 |
| ★ **50**（一般公開） | 16 人 | **$5.64** | $6.08 | $7.57 |
| 100 | 33 人 | $6.81 | $7.45 | $10.62 |

- **見込み**は、実際に使う CPU の見込みで計算した。**止める仕組み**は、終わった run を「測った CPU の 1.25 倍」で数える（#1194。測れなければ全部使ったとみなす）ので、同じ件数でも高く出る。上限に当たるかは、こちらで決まる。表は定期の仕事も Cloudflare で動く形。今は GitHub で動くので、その分が無く、上から $5.00・$5.00・$5.00・$5.11・$5.65・$7.02。
- 最悪の取り置き（1 件 約 $0.39）も入れて、**拡張込みで何件まで受けられるか**【計算。2027-01-02、#1194 の台帳のコード。A と V は #1184 の平均（218 秒・156 秒）か 2027-01-02 の練習（272 秒・211 秒、CPU 19 秒・73 秒）。拡張の 681 秒・CPU 300 秒は #1184 の見込みで、**Container では測っていない**】:

| | 平均、$6 | 練習、$6 | 平均、$10 | 練習、$10 |
|---|--:|--:|--:|--:|
| **今**（定期の仕事は GitHub） | 49 | 52 | 194 | 206 |
| 定期の仕事も Cloudflare | 33 | 35 | 179 | 189 |
| 今。拡張の CPU だけ測れない | 29 | 30 | 113 | 117 |
| 今。CPU がどれも測れない | 20 | 18 | 80 | 72 |
| 定期も Cloudflare で、CPU がどれも測れない | 14 | 12 | 74 | 66 |
| 今。全部が時間切れまで動く | 4 | 4 | 14 | 14 |

- **15 件は約束しない。** いつもどおりなら $6.00 に余裕があるが、時間切れまで動く生成が混ざると急に減る。平均の組で、月の初めの 1 件が時間切れなら 35 件、2 件なら 22 件、**3 件なら 8 件**まで（定期の仕事も Cloudflare なら 20・6・3 件）。$10.00 と 50 件の組も、時間切れが 11 件あると届かない（同 10 件）。件数の上限は「ここまで」で、「必ずここまで」ではない。
- 全体の件数を上げる時は、費用の上限も同時に見直す。**先に #1187 の 1〜3 を入れる**（まだ作っていない）。
- 15 件は 5 人で埋まり、公開のサービスには足りない。50 件でも、3 件使い切る人なら 16 人まで。
- 50 件へ移る前に 1 か月測る。拡張のメモリと CPU はまだ測っておらず、月 50〜100 件での OpenAlex・Semantic Scholar の余裕も、だれも確かめていない。
- 全部の生成が時間切れまで動くと、50 件で約 $24、100 件で約 $44 になる【計算】。請求を守るのは、件数ではなく取り置きの仕組み。

**何を 1 件と数えるか**

| すること | 1 人の件数 | 全体の件数 | 費用 |
|---|---|---|---|
| 新しく作る（後から届く拡張も込み） | 1 | 1 | 数える |
| 自分で「新しく作り直す」 | 1 | 1 | 数える |
| **できた家系図を開く・見直す・書き出す** | **0** | **0** | 0 |
| ★ 前にできた結果の使い回し（D-58-26） | 0 | 0 | ほぼ 0 |
| 作成中の同じテーマに後から加わる | 0（使い回しと同じ） | 0 | 0 |
| 途中の版から完成の版へ（D-58-27） | 0（同じ 1 件） | 0 | 増えた分を数える |
| こちらの都合で失敗 | 戻す（月 3 回まで） | 戻さない | 使った分を数える |
| 始まる前に取り消す | 戻す | 戻す | 0 |
| 始まった後に取り消す・できた後に消す | 戻さない | 戻さない | 使った分を数える |
| 始める直前に取り消し、何も起こしていなかった（台帳に記録がある） | 掃除が後から戻す | 戻す | 0 |
| 開発の練習、22 テーマの拡張と定期の更新 | — | 数えない | **数える** |

- **依頼の回数にも上限を置く（#1217）。** 件数が戻る依頼も、費用の台帳には行が残る。台帳は公開の生成と共用で、5,000 行でいっぱいになり、`enforce` の時は翌月まで Cloudflare でどれも始められない（訪問者の依頼は GitHub へ進む）。だから、1 人は月 30 回まで（`charges` の `build` の行を状態を問わず数える。退会して作り直しても同じ。符号は `user_month_attempts`）、全体は 1 日 50 回まで（台帳。符号は `day_full`）。全体の上限だけで、1 か月に多くて 1,550 行。**混んでいて断られた依頼も 1 回に数える**ので、画面から自動で頼み直さない。
- 使い回しは費用がほぼ無いので、**本人の 3 件・全体の件数・費用の上限に達した後でも使える**。探りを防ぐ月 30 件の上限だけが効く。
- 失敗を戻すのは月 3 回まで。わざと失敗する名前を送り続けて、全体の枠を使い切らせないため。

**費用の上限の数え方**

- Container を起こす全部の仕事（生成・検査・拡張・練習・定期）が、**起こす前に**同じ「費用の許し」の台帳（DO）から許しを取る。許しの無い起動の道を作らない。今のコードは練習を別に数え、超えた分を GitHub へ流すので、**これは新しく作る仕事**になる（§11 の 4b-1）。
- 費用 = $5 ＋（使ったメモリ・CPU・ディスクのうち、込みの枠を超えた分 × 単価）。使った量は「起動から、止まったと確かめるまでの時間 × 割り当てた大きさ」。CPU は、終わった run は測った時間（#1187 の `cpu_ms`）の 1.25 倍で、全部使った量を超えない。測れない・0・有りえない大きさ・止められた run と、取り置きは、全部使ったとみなす。
- 始める前に**最悪の額を先に取り置く**。初版と拡張がどちらも時間切れまで動くと 1 件 約 $0.39【計算。4 GiB、合計 91 分、CPU を全部使う仮定】。終わったら実際の量に直す。止まったと確かめられない間は、取り置いたままにする。
- 「使った分＋取り置き＋これからの最悪の額」がその段の上限（$6.00 か $10.00）を超えるなら断る。22 テーマの定期の仕事が Cloudflare で動くようになったら、月の初めにその分を取り置く（今は GitHub なので取り置かない）。
- 月をまたぐ生成は、始めた月に全額を数える。
- 受け付けた家系図の拡張は、受付の時に取り置いてあるので、途中で上限に達しても止まらない。**練習と新しい依頼は止まる。** 定期の仕事も、取り置きを超える分は止まる。（今の台帳は初版の終わりに拡張の分も返す。PR 8 で直す。§5.4）
- **これは見込みで、請求そのものを止める仕組みではない。** 1 日 1 回 Cloudflare の使用量と比べ、多い方を採る（読み取りだけの鍵が要る。無い間は見込みだけで数える）。多い方を採るので、数えた額が途中で下がることはない。Cloudflare にも「使いすぎを止める」設定があるが、Workers の要求と CPU だけが対象で、Container には効かない。だから、この台帳が本当の歯止めになる。

**実装の記録（4b-1、#1194。スイッチは切）**

- 台帳・スイッチ・状態は設計 57 §19.7.12、操作は runbook の「費用の許し」。コードは `apps/api/src/pipeline/cost-permit.ts`。
- 上限の定数は `invite` までの組の $6.00。一般公開の組（$10.00）へは PR で移す。
- 定期の仕事の分（平均の 1 か月分。30 分の生成と 75 秒の検査が週 1 回）は、**まだ数に入れない**。定数 `WEEKLY_JOBS_ON_CLOUDFLARE` が `false`。**定期の仕事を Cloudflare に移す PR が、起動の口（種類 `scheduled`）と一緒に `true` にする。** 片方だけだとテストが落ちる。入れると CPU の込みの枠 375 分のうち 282 分を使う。
- まだ無いもの: 拡張・定期・非公開の起動そのもの（種類の名前だけある）、受付の時に拡張の分まで取り置くこと、Cloudflare の使用量との 1 日 1 回の比べ（鍵が要る）、80% の知らせ。**非公開の生成を足す PR が入れるもの**（#1194 のコメント）: ちょうど `enforce` でなければ断る、種類 `private`（今は `rehearsal-` でない依頼を全部 `visitor` と数える）、どの断りでも GitHub へ流さない、拡張の最悪の額を受付の時に取り置く。

**確かめる順番**（全部サーバー。費用のかかる仕事と、外の API を呼ぶ前に終わる）

1. ログイン、停止（`blocks`）、受付の開閉、入力の形、止める一覧
2. 公開の見本・自分がもう持っている物・使い回せる結果があれば、そこで終わり（新しい家系図の件数は減らない）
3. D1 の 1 回の `batch()` で、1 人の件数（`charges`）と依頼（`requests`）を一緒に書く。家系図の番号もここで決めて画面に返す。上限なら、どちらも書かれない（§5.7）
4. 同じ番号で、全体の件数・1 日の件数・費用の取り置きを、**1 回の操作で**取る（DO）。断られたら `charges` を `released` にし、依頼の行を消す
5. 生成を始める

- **分からない時は断る**: 表・台帳・設定が読めない、値がおかしい、天井を超えている、単価の版が合わない、鍵の確かめ値が合わない。今の台帳は読めない時に「満杯」とみなして GitHub へ流すが、非公開の道では流さずに断る。
- 3 と 4 の間で落ちると、本人の件数が `held` のまま残る（余分に作れる側には倒れない）。15 分ごとの掃除が、DO の台帳に同じ番号の生成が無いものだけを `released` にする。依頼の行が無いことは理由にしない。退会で依頼が消えても、件数は戻らない。
- 断る答えは 429 と、理由の符号と、次に開く時刻。`cost_busy` だけは時刻を付けない。画面の残り件数は目安で、判断はいつもサーバーがする。
- 月は今の台帳と同じ UTC で区切る。**日本では毎月 1 日の午前 9 時に開く**ので、画面には時刻まで出す。Cloudflare の請求の締め日とは違うことがある（§14）。

**文言**

| 場面 | 文言 |
|---|---|
| 依頼の欄の上 | 「今月はあと 2 件作れます（1 人 3 件まで）。次に増えるのは 3月1日 午前9時です。」 |
| 1 人の上限（A: 一覧で、依頼の欄を閉じている時） | 「今月の 3 件を使い切りました。**3月1日 午前9時（日本時間）**からまた作れます。作った家系図は、これまでどおり見られます。」 |
| 1 人の上限（B: 依頼の欄を開き、送る前） | 「今月の 3 件を使い切りました。新しく作れるのは **3月1日 午前9時（日本時間）**からです。公開中のテーマや、すぐに見られる結果があるテーマは、今も［作る］から開けます。件数は減りません。」 |
| 1 人の上限（C: 新しい生成が要る依頼を、サーバーが断った後。B は消す） | 「このテーマは、今は作れません。今月の 3 件を使い切っています。**3月1日 午前9時（日本時間）**からまた作れます。作った家系図は、これまでどおり見られます。」 |
| 1 人の依頼の回数（`user_month_attempts`、月 30 回） | 「今月は依頼の回数が多いため、新しい依頼を受け付けられません（取り消した依頼も回数に入ります）。**3月1日 午前9時（日本時間）**からまた依頼できます。作った家系図は、これまでどおり見られます。」 |
| 全体の上限 | 「今月は、全員分の受付がいっぱいになりました。**3月1日 午前9時（日本時間）**に再開します。あなたの件数は減っていません。作った家系図は、これまでどおり見られます。」 |
| 1 日の上限 | 「今日の受付はいっぱいになりました。**明日の午前9時（日本時間）**に再開します。あなたの件数は減っていません。」（次に UTC の日が変わる時刻を出す） |
| 費用の上限 | 全体の上限と同じ文。費用のことは書かない |
| 作成中のものが多い（`cost_busy`） | 「今は作成中の家系図が多く、新しい受付ができません。作成が終わると空くので、しばらくしてからもう一度お試しください。あなたの件数は減っていません。」（日時は約束しない。費用のことは書かない） |
| 確かめられない | 「今は受付を確かめられません。時間をおいてお試しください。あなたの件数は減っていません。」（日時は約束しない） |

1 人の上限に達しても［作る］は押せる。公開中のテーマ、持っているテーマ、すぐに見られる結果があるテーマは、件数を減らさずに開ける。押せなくするのは、持てる数（50 件）に達した時、送信中、受付を止めている時だけ。判断はサーバーがする。
| 使い回し | 「すぐに見られる結果がありました。今月の件数は減っていません。」 |
| 管理画面 | 「今月の全体: 8 / 15 件」「費用（止める仕組みの数え方）: $5.33 / $6.00（取り置きを含む）」「実際の見込み: $5.00」「全体の上限（0〜15）」「1 人の既定（0〜10）」。一般公開の後は 0〜50 と $10.00 |
| 管理者が上げる時 | 「全体の上限を 30 件から 50 件に上げますか？ 止める仕組みの数え方で月 約 $6.08、実際の見込みは約 $5.64 です。費用の上限 $10.00 は変わりません。」［やめる］［上げる］ |
| 費用の上限で届かない件数 | 「費用の上限 $6.00 では、この件数まで作れません。」保存させない |
| 費用の上限に近い（80%） | 管理画面に「費用の見込みが上限に近づいています。」と出し、見張りからも知らせる |

**上限を保存できるかの判定**は、その件数の「止める仕組みの数え方」の額（1 件ごとの取り置き $0.39 は足さない）が費用の上限以下かで行う。15 件は $5.14（CPU がどれも測れなければ $5.73〜5.84）なので $6.00 で保存できる。実際の受付は、時間切れや取り置きのため、15 件の手前で止まることがある。

断る時も、入れたテーマ名は欄に残し、［見本を見る］［自分の家系図へ］を出す。来月分の予約は受け付けない。

- 上限を今の使用数より下げると、その時から新しい受付だけが止まる。受け付けたものは最後まで作る。
- Google アカウントを何個も作れば、1 人の上限はくぐれる。全体と費用の上限が最後の歯止めで、**最悪でも請求の見込みは、その段の上限（$6.00 か $10.00）で止まり、ほかの人がその月に作れなくなる**。続くようなら、招待した人だけの状態に戻す。

### 7.3 費用

| 項目 | 値 | |
|---|---|---|
| アカウントの分（D1・R2・Worker） | 追加 $0 | 【推定】月 1,000 人が各 150 回読んでも 15 万回。込みの枠は Worker 1,000 万回、D1 の読み 250 億行 |
| 結果の置き場 | 年 1.1 GB 未満 | 【計算】月 50 件 × 12 か月 × 最大 1.8 MB。前の版は 24 時間以内に消える。無料枠は 10 GB |
| 新しい 1 件（拡張つき） | 1.25 GiB 時間 | 【計算、#1187】メモリ 4 GiB 化などの 1〜3 の後。速さの改良で減る見込みだが、再計算が要る（§8.4）。§7.2 の額には入れていない |
| 月 10 件と定期の仕事 | 17.9 GiB 時間、合計 $5.00 | 【計算、#1187】込みは 25 |
| 月 15 件 | 24.2 GiB 時間、$5.00 | 【計算、#1187】余裕がほぼ無い |
| 月 50 件 | 68.0 GiB 時間、$5.64 | 【計算、#1187 の模型】 |
| 使い回し 1 件 | ほぼ $0 | 【推定】 |

- 月 3 件を使い切る人 1 人で 3.75 GiB 時間、枠の 15 %【計算】。件数ごとの費用と、止める仕組みは §7.2。見ることは、ほぼ費用がかからない。
- 非公開の家系図には週次の「新着」を付けない。件数に比例して費用が増え、OpenAlex の呼び出しも直近で 200 回中 179 回を使っている【実測、#1187】。
- 開発の練習も同じ込みの枠を使い、費用の上限に数える。

## 8. 新しい生成の道

```
受付（ログイン・件数・止める一覧・22 テーマとの重複）
 → 生成（A）→ 検査（V、外のデータを読まない別の Container）
 → 合格した結果だけを非公開の R2 に置く → D1 に「できた」と書く → 本人の画面に出る
```

### 8.1 残す検査・やめること

| 今あるもの | これから |
|---|---|
| G1 形、G2 スキーマと契約、G3 公開の守り、G4 監査済みテーマ、G5 集計、G6 監査、G7 時刻、G8 データのテスト、G9 読み飛ばしなし、G10 木の同一 | **全部そのまま残す。** 全体に関わる G4・G8 は非公開の 1 件には余分だが、外すと検査のコードと証明が 2 種類になる。軽くするのは、次の「検査の分け方」を検査の側のレビューに通してから |
| 生成と検査を別の Container に分けること | 残す |
| 止める一覧 | 残す。受付・保存の直前・**読むとき**に、image の中の写しではなく**最新**を見る。論文・著者ごとの一覧を足す（§8.6） |
| 作り直しが半分未満に縮まない検査 | 残す。比べる相手は、頼んだ本人が今持っている同じテーマの版 |
| develop への commit、Publisher、先端の競り合いの確かめ | やめる |
| `pages.yml`、web build、bundle の検査、サイトの一覧に出るまでの見張り | やめる（サイトは変わらない） |
| 公開の後の全テスト | やめる。データの commit が無い。コードの merge のテストは今のまま |
| GitHub へ渡す予備の道 | やめる。**今のリポジトリでは、実行の入力としてテーマ名が公開される** |

集計 3 つは検査のために作るが、残すのは本人の画面に要る 1 行（品質と件数）だけ。

**検査の分け方は見送り**（2027-01-02、#1202）。土台を固定した上で、家系図に左右されないテストを image ごとに 1 回だけ走らせる案だった。測ると、分けられるのは 45 個のうち 37 個でなく **31 個**で、残り 14 個は 1 件ごとに要る（37 個と数えた中の 6 個は、テーマの一覧か共有の集計を読んでいた: `review-808`・`commit-client`・`commitAndPush`・`containerGate884`・`containerReplayGate992`・`dataOnlyCheckCli`）。31 個を省き、G6 を G8 と並べても、短くなるのは AMD の機械で 5.9・6.6 秒、Intel で 10.0 秒【実測、CI の 3 台、各 5 回の中央値】。見込んでいた約 9 秒に多くの機械で届かず、合格の証明を作る・結ぶ・断る仕組みに見合わない。**45 個を毎回、全部走らせる。** もう一度考える時も、31 個の一覧が使えるのは**新しいテーマ**だけ。今あるテーマを置き換える時は、そのテーマのファイルを読むテストがあるので、45 個を全部走らせる。

### 8.2 検査の土台を image に固定する（D-58-7 ★）

今は develop の先端を土台にするので、コードが少し変わるたびに image とずれ、GitHub へ渡っている。非公開の結果は develop に積まないので、**土台は image を作った commit でよい**。これは非公開の生成だけの新しい形として足し、公開の道の土台は今の develop の先端のままにする。ずれが起きなくなり、予備の道が無い弱さを補える。土台の写しを image の配備のときに 1 回 R2 に置けば、GitHub から毎回取る必要も無くなる（今の取得は平均 19.3 秒【実測、#1187】。リポジトリを非公開にすると、今の取り方はそのままでは使えない）。22 テーマとの重複と止める一覧は、土台とは別に最新を見る。

**実装の記録（5a と、待ちの確かめ、#1202。入口は無い）**

`containerGate.ts` の `runContainerVerifyGate` に、非公開の形（`privateForm`）を足した。公開の道は、命令・順番・土台・待ちの間隔のどれも変えていない（命令の列をテストで固定した）。関門そのもの（`gate.ts`）は 1 行も変えず、2 つの形は同じ関門を同じ引数で呼ぶ。違うのは、土台の確かめ、入力の種類、待ちの間隔（1 秒ごと）、残すものの 4 つだけ。

- **土台**: T は image が自分で覚えている commit（`.paperpilot-image-code.json` の `revision`）と同じでなければ、何も取りに行かずに `code_drift`。commit を知らない image（`unknown`）では動かない。取ったファイルの木が、その commit の木と同じことも今までどおり確かめる。
- **develop が動いても関係ない**: 先端がどこかを聞かない。公開の道の `not_fast_forward`（2027-01-02 の練習は、途中の merge でこれになった）は、develop に積む時の確かめで、非公開には積む所が無い。代わりに見るのは、上の土台と、A の候補が同じ T から作られたこと。
- **公開も commit もできない**: 合格して残るのは `paperpilot-private-result-v1`（そのテーマのファイルと目録だけ。集計 3 つと木の番号は無い。土台に同じ名前のテーマがある時は、そこにある付属のファイルも入るので、5c は重複を先に断る）で、リリースは作らない。リリースの受け口、Publisher の目録の確かめ、公開の V は、どれもこれを断る。反対に、非公開の形は、公開のリリースを入力として受け取らない。
- **入口**: 起動の要求・環境変数・Worker のどこにも、この形を選ぶ名前が無い。名前を足した要求は `invalid_gate`。つなぐのは 5c で、その時に守る条件は §11 の「5c の条件」。
- **まだ無いもの**: 最新の止める一覧・22 テーマとの重複・作り直しの縮みの確かめ（§8.1）は、この形の外（§11 の「5c の条件」）。土台の写しと結果を R2 に置くことも 5c で、今は土台を GitHub から取る。
- **G6 を G8 と並べるのはやめた**: 作って測ると 0.4〜1.1 秒しか短くならなかった（§8.4）。そのためだけに、命令を動かす仕組みがもう 1 つ要り、`gate.ts` も変わる。

**1 つずつの検査**（罠 = わざと壊した家系図や命令の失敗で、両方の形が同じ言葉で断ることを確かめたもの）

| 検査 | 見るもの | 公開 | 非公開 | 両方で捕まえた罠 |
|---|---|---|---|---|
| 入力 | 出来事の時刻が先でない | ○ | ○ | 先の時刻 |
| G1 形 | 許したテーマの、決まったファイルだけ | ○ | ○ | 別のテーマ、集計、知らないファイル（どれも関門の前に、候補の読み手が断る） |
| G2 スキーマと契約 | 版、関係のラベル、確信度、理由、出どころ（provenance）、判定の方法、引用の詳しい分類、同じ論文の二重、空の feed | ○ | ○ | 13 種類（それぞれ 1 つ以上） |
| G3 公開の守り | 公開の基準に届かない置き換え、監査済みテーマの置き換え | ○ | ○ | 2 種類 |
| G4 監査済みテーマ | 監査済みテーマが変わっていない | ○ | ○ | 無し（G3 が先に断る） |
| G5 集計 | 集計 3 つの作り直し | ○ | ○ | 無し |
| G6 監査 | 種の論文の話題、検索の索引 | ○ | ○ | それぞれの命令の失敗 |
| G7 時刻・重複 | 作った時刻が先でない、ほかのテーマとの重なり | ○ | ○ | 無し |
| G8 データのテスト | 45 個全部 | ○ | ○ | テストの失敗 |
| G9・G10 | 読み飛ばし無し、木が同じ | ○ | ○ | G9 の命令の失敗。G10 は無し |

罠が無い所も、同じ関門・同じ引数・同じ命令であることをテストで固定している。

**今の公開の関門が見ていないもの**（非公開でも同じ。初めの 2 つを足すのは別の仕事、#1220。2 つとも、わざと壊した家系図が両方の形で合格した）:

- **実装の土台の論文の除外一覧**（`lineage_denylist.json`）: 生成の時に外すだけ。G4・G6 の監査の命令は、テーマの家系図を対象に入れていない。
- **引用文の長さ**: 生成の時に 280 字で切るだけ。約 6,000 字を足した理由の文も合格する。
- **ライセンス**: 家系図ごとに見る検査は無い。出典の表示は画面と §8.6 の仕事。

### 8.3 記録と、戻し方（git なし）

- 結果ごとに変えない目録を 1 つ書く: 生成の番号、image の commit、規則の版、各ファイルの sha256、全部の検査の結果、時刻。利用者の情報は入れない。
- ファイル → 目録 → D1 の順に書く。途中で切れても、読めるのは D1 に「できた」と書かれたものだけ。残ったファイルは掃除で消す。
- 1 件の戻し: 結果の状態を「停止」にすると、持ち主全員からすぐ見えなくなる。前の版がまだあれば（持ち主がいない版は 24 時間以内に消える）、そちらへ指し直せる。無ければ「もう一度作れます」と出し、件数に数えない。
- 規則の誤りが見つかったとき: `rules_version` で対象を数え、印を付けて「作り直せます」と出す。全部を自動で作り直すと費用の枠を超える。
- **失うもの**: git なら差分が人の目に見え、履歴が GitHub にも残った。今後は D1 と R2 が正で、両方を消せばなくなる。D1 は 30 日戻せるが、R2 の消したファイルを戻す仕組みは無い。結果は作り直せるので受け入れる。

### 8.4 見えるまでの時間

| 依頼 → 本人に見えるまで | ふつう | 遅い回 | |
|---|--:|--:|---|
| 今の本番、公開の道（GAN、1 件） | 338 秒 | — | 【実測】 |
| **非公開の道、今のコードのまま** | **255 秒** | 327 秒 | 【計算】18 件の記録から |
| **非公開の形の検査（S1 の残り）** | **約 253 秒** | 約 325 秒 | 【計算】引いた約 2 秒は、待ちの確かめを 1 秒ごとにする分【計算】だけ |
| さらに、途中の版を先に見せる（D-58-27） | **再計算が要る**（前の計算では 167 秒） | 再計算が要る（前の計算では 253 秒） | 前の計算は、外した S2 の短縮を含むので、実際はこれより遅い見込み |
| 使い回し | 数秒 | | 【推定】 |

| 拡張の始まり → 拡張版 | ふつう | 遅い回 | |
|---|--:|--:|---|
| 今のコードのまま | 766 秒 | 962 秒 | 【計算】GitHub での 4 件から。Container では未測定 |
| 予定の改良の後 | 再計算が要る | 再計算が要る | 1 つずつの見込みは下の表 |

- 「ふつう」は中央値、「遅い回」は初版が 18 件中の悪い方から 2 番目、拡張が 4 件中の最悪。初版では、18 件に 1 件ほどは「遅い回」よりさらに遅かった。
- S1 は 16 秒の見込みだったが、残ったのは約 2 秒で、大きな短縮ではない。待ちの確かめを 5 秒ごとから 1 秒ごとにする分で、測った値ではない【計算。待ちの平均が 2.5 秒から 0.5 秒になる】。テストの分け方は見送った（§8.1）。G6 を G8 と並べる形は、作って測ってから外した: 0.4〜1.1 秒【実測。2027-01-02、image の中、CPU 4 つ、CI の 4 台で各 6 組の中央値、G6＋G8 の時間】。G8 だけで CPU をほぼ使い切るので、並べても縮まない。
- **本番の 1 件で生成と検査が約 223 秒で終わった記録を、ふつうの速さとして使わない。** GAN は中央値より軽いテーマだった。
- 5 分の目標（#570）には、ふつうの回は入る。遅い回は、非公開の形の検査でも約 25 秒超える。
- 待ち時間を決めるのは計算ではなく、arXiv の間隔と S2 の混雑。間隔は縮めない。
- 最初の 5 件で測り直す。

**速さの改良の順**（どれも関係の判定と検査の強さを変えない）

| 改良 | 中身 | 初版 | 拡張 | いつ |
|---|---|--:|--:|---|
| S1 | 待ちの確かめを 1 秒ごとに。非公開の生成だけ。検査の分け方（§8.1）と、G6 を G8 と並べること（実測 0.4〜1.1 秒）は**見送り** | −約 2 秒【計算】 | 同じくらい | 5a と一緒に入れた（#1202） |
| S2 | arXiv のページを、答えが変わりうる時だけ読む | **やめた**（計算し直すと中央値で 5 秒。線は 10 秒） | −31〜54 秒【推定】 | 初版には入れない。拡張で使うかは、PR 8 の時に決める |
| S3 | 拡張の検査を、付属のファイルより先にする | 0 | −28 秒【実測、GitHub】 | PR 8 と一緒 |
| S4 | 初版で読んだ答えを、拡張で使い回す（その 1 件だけ。終わるか 24 時間で消す） | 0 | −141 秒【計算】。S2 を入れた前提なので、再計算が要る | PR 8 と一緒 |
| S5 | 途中の版を先に見せる | 再計算が要る（前の計算では −55 秒） | 0 | D-58-27 の確認の後 |

**途中の版（D-58-27 ★ 見せる。オーナーの確認待ち）**

- arXiv のページを待たずに 1 度仕上げて本人にだけ見せ、arXiv の分が届いたら完成の版へ替える（差は前の計算で約 1 分。再計算が要る）。**両方とも全部の検査を通す。**
- まだ文を読んでいない関係は、ただの「引用」と出す。間違いではなく、途中。強い関係と論文が後から増えることがある。印の文言は §3.3。
- 書き出しと使い回しは、完成の版から。完成の版が検査に落ちた時は、途中の版と印を残し、件数を戻す。
- やめる線: 短縮が中央値で 40 秒に届かない、または完成の版が 10 秒より遅くなる。
- 2027-01-01 に、公開のサイトでは「薄い版を先に出す」を選ばなかった。本人だけの画面で、すぐ完成の版に替わるという新しい条件なので、もう一度聞く。**再計算して 40 秒の線に届くと分かるまで、作り始めない。**

### 8.5 拡張版が先に要る

初版は 18〜28 論文、拡張版は 58〜122 論文【実測、4 テーマ】。拡張は今 GitHub で動き、公開の commit をする。**拡張を Cloudflare に移すまで、非公開の家系図は小さい初版のままになる。** 今の 14 分の上限では足りない例もある（GAN は 14 分 58 秒）。拡張には 30 分の上限と、最悪の額の確かめが要る。一般公開の条件に入れる（D-58-12 ★）。拡張にかかる時間は §8.4。

### 8.6 出典と権利

本人だけに見せても、出典の義務は無くならないものとして扱う。

| 元 | すること |
|---|---|
| Semantic Scholar | 規約 4 条の「Semantic Scholar」の表示を非公開の画面にも出す。ODC-BY 4.3 の知らせも付ける。**書き出しは写しを渡すことになりうるので、ファイルの中にも出典とライセンスを入れる**（4.2）。API キーは共有しない |
| OpenAlex | CC0。表示の義務は無いが、今の謝辞を続ける |
| arXiv | 書誌情報は CC0。PDF や本文は置かず、リンクは arxiv.org へ。間隔の決まりは全体で 1 つのまま。アカウントを増やして回避しない |
| 引用文 | 著者に権利がある。1 文・引用符・論文名とリンクの今の形を守る。非公開なら自由、とは考えない（要確認） |

**削除の依頼は、非公開の結果にも効かせる。** 今ある止める一覧はテーマ単位だけで、論文や著者の単位が無い。今のままだと、外した引用文が次の生成で戻りうる。次を足す。

- **論文・著者ごとの止める一覧**（D1 の `item_blocks`）。「全部」と「引用文だけ」の 2 種類。受付の番号を付ける。
- 結果ごとに、入っている論文と著者を `result_items` に書く。運用者の道具が、論文の ID から結果を探せる。
- 一覧は生成の始め・保存の直前・**読むとき**の 3 回、最新を見る。載る前に作った結果は、その場で見えなくなる。依頼に沿って作り直した新しい結果は見える（作り直しは件数に数えない）。
- 持ち主には「権利者の依頼で変更」とだけ出す。
- 公開の 22 テーマにも同じ依頼を、今の手順で当てる。

道具と一覧は `invite` の前に要る（§11 の 10a）。

## 9. 今ある部品はどうなるか

| 部品 | これから |
|---|---|
| 公開中の 22 テーマ | 見本として残す。直しと作り直しは、今の GitHub の PR と `regen-themes` |
| 学会の系譜とカタログ | 変えない |
| 拡張 | 22 テーマの分は今のまま。非公開の分は Cloudflare に新しく作る |
| 定期の更新（新着・再試行・学会の見張り） | 22 テーマと学会だけ。件数は増えない |
| 取り下げ | 22 テーマは今の手順。非公開は §8.6 |
| Publisher | 訪問者の依頼では使わなくなる。切り替えて 30 日は閉じたまま残し、その後に別の PR で外す |
| GitHub の予備の道 | 新しい依頼では使わない。`theme-on-demand` は見本の手入れ用に残す |
| 先出しのスイッチ（`theme_fresh`） | `on` にしない。D-57-72 の承認は要らなくなる。「公開前に R2 から見せる」考え方と確かめのコードは、§8 で使い回せる |
| 依頼の受付（`POST /api/themes`） | 閉じたまま。§11 の最後で外す |

**#1184 の項目**

| 項目 | 判断 |
|---|---|
| 1. 月 10 件の上限 | 要る。ただし「超えた分は GitHub」は、非公開の依頼では「次に開く日を出して断る」に変える |
| 2. Cloudflare へ移す仕事 | **拡張は必須になり、先に行う。** 新着・再試行・見張りは今の計画どおり。**どの仕事も、起こす前に費用の許しを取る。** **依頼ごとの公開の移動は要らなくなる。** コードと見本のためのサイトの公開は残るが、急がない |
| 3. 公開リポジトリ頼みを直す | 要る。22 テーマの一覧はほぼ変わらないので、サイト自身の一覧を読めば足りる。**検査の土台の取得と、削除依頼の窓口も対象に足す** |
| 4. 自動テストを減らす | 要る。依頼ごとの commit の分は消えるが、大半は開発のテスト |
| 5. 非公開にする | 家系図を隠すためには必須でなくなる（リポジトリに入らないため）。時期は費用で決められる |
| データ用の別の公開リポジトリ（D-56-15 c） | 要らない |

取り下げた道だけに関わる Issue（#1158 の残り、#1070・#1077・#1079・#1091 の一部、#570 の後半）は、切り替えの後に 1 件ずつ見て閉じる。今は閉じない。

## 10. 管理者と管理画面

### 10.1 役の確かめ方

- 役は D1 の `users.role` だけが正。cookie・画面・要求の中の値は、役の判断に使わない。
- `/api/admin/*` は、**1 回の要求ごとに**サーバーが次を全部確かめる: (1) ふつうのセッション、(2) D1 の今の `role = 'admin'`（管理者は停止できない決まり。§5.7）、(3) 管理者用の短いセッション、(4) 消す・止めるなどの操作なら直前の確かめ直し、(5) §5.3 の CSRF の守り。
- 確かめは入口の 1 か所に置き、口の一覧に「必要な強さ」が書かれていない口は動かない。読めない・分からない時は断る。
- 管理者でない人には、口は全部同じ 404。`/admin/` は静的な枠だけなので URL を知れば開けるが、「見つかりません」と出て、データは何も来ない。
- 一般の口（表示名の変更など）は、受け取る欄を名指しで決める。`role`・`month_limit` を送っても無視ではなく断る。

### 10.2 役を付ける・外す

**役は、ウェブの画面からは付けることも外すこともできない（D-58-17 ★）。** 管理画面が乗っ取られても、管理者を増やせないようにするため。

| すること | 手順 |
|---|---|
| 最初の管理者 | 1. オーナーがふつうにアカウントを作る。2. アカウント番号を運用者に伝える。3. オーナーの承認の後、運用者が Cloudflare の権限で、用意した命令を 1 回流す。4. 画面の外で出した 1 回きりの登録コード（10 分）で、オーナーがパスキーを登録する |
| 管理者を足す・外す | 同じ命令。相手の番号・理由・承認した Issue の番号が要る。外すと、その人の管理者用のセッションとパスキーも消える |
| 取り違えの防ぎ | 命令は、まず番号・作った日・今の役を出すだけ。書くには、もう一度番号を入れる |

**最後の 1 人を失わない守り**

- 「有効な管理者が 0 人になる変更」を、命令の条件と D1 の表の決まり（trigger）の両方で断る。管理者の停止、停止中の人への役の付与、管理者のままの削除、`REPLACE` での置き換えも、表の決まりが断る（§5.7）。最初の 1 人を足す前は、この決まりに当たらない。
- 交代は「先に 1 人足す、その後に外す」の順だけ。管理者は画面から停止も削除もできない。
- オーナーが Google のアカウントかパスキーを失ったときは、Cloudflare の権限を持つ人が画面の外から新しい番号に役を付けるか、登録コードを出し直す。**入口の最後の鍵は Cloudflare のアカウント**なので、その 2 段階認証と復旧コードが大事になる。
- 最後の管理者が乗っ取られたときは、役を外す代わりに、スイッチ `admin` を `off` にして管理画面を全部閉じ、セッションを消す。一般の利用者には影響しない。

### 10.3 管理者のログインの守り（D-58-18 ★ パスキー）

| 案 | 評価 |
|---|---|
| a. Google でもう一度確かめる | 作るのは楽。ただし Google の `prompt` には「必ずパスワードを聞く」指定が無い。最後に確かめた時刻（`auth_time`）は、設定で有効にすれば受け取れる。Google にログインしたままの端末を取られると弱い |
| ★ b. Google ＋ パスキー | 管理画面に入る時と、消す・止める操作の直前に、端末の指紋・顔・暗証番号を求める。偽サイトに強い。作る手間は増えるが、使うのは管理者だけ |

- 管理者用の cookie は `__Host-pp_admin`（`SameSite=Strict`）。15 分使わなければ切れ、最長 1 時間。ふつうのセッションが 30 日残っていても、管理画面には入れない。
- **確かめ直しが要る操作**: アカウントの停止・再開・削除、受付の再開、上限を上げる、中身を開く。確かめは 5 分・その 1 操作だけに効く。受付を**止める**のは急ぐので要らない。
- パスキーは 2 つ登録する（端末を失う時のため）。2 つ目の登録には 1 つ目での確かめが要る。パスキーはドメインに結びつくので、独自ドメインに移ると登録し直しになる。**本番の登録は、ドメインを移した後に行う。**

### 10.4 画面と文言

PC では左に一覧・右に中身。スマホでは上の選択欄で切り替え、表はカードにする。止める操作はスマホでも 2 回押せば届く位置に置く。

| 画面 | 見えるもの | できること |
|---|---|---|
| **概要** | 「受付: 動いています」「今月の新しい家系図 8 / 15 件」「今月の費用（止める仕組みの数え方） $5.33 / $6.00」「対応が要ること 1 件」 | 受付を止める・再開する |
| **利用者** | アカウント番号、作った月、最後にログインした月、家系図の数、今月の件数、状態（利用中・停止中）、役。**表示名・テーマ名は出さない** | 番号で探す、詳細を開く |
| 利用者の詳細 | 上と同じ項目と、そのアカウントへの操作の記録 | 1 か月の上限を変える、停止・再開、全端末ログアウト、削除 |
| **利用量と費用** | 月ごとの件数と上限、生成の時間とメモリ、込みの枠の残り、費用（止める仕組みの数え方と、実際の見込みの両方） | 全体の月の上限（0〜その段の天井）と 1 人の既定（0〜10）を変える。費用の上限で届かない件数は保存できない（判定は §7.2）。費用の上限は見るだけ |
| **失敗と知らせ** | 生成の番号、日時、止まった段、理由の符号、止まったままの生成、**非公開用の**遮断器、見張りの結果。**テーマ名は出さない** | 止まった生成を終わらせる、遮断器を開く・閉じる |
| **公開の見本** | 22 テーマの名前、論文の数、品質、最後に直した日 | 見るだけ。直す・外すは今の GitHub の手順へのリンク |
| **操作の記録** | §10.6 | 見る、期間と種類で絞る |

| 場面 | 文言 |
|---|---|
| 入口 | 「管理画面に入るには、もう一度本人確認が必要です。」［パスキーで確かめる］ |
| 受付を止める | 「新しい家系図の受付を止めますか？ 作成中のものは最後まで進みます。作った家系図は見られます。」［やめる］［受付を止める］ |
| 再開 | 「受付を再開しますか？ 今月の残りは 4 件です。」［やめる］［再開する］ |
| 上限を変える | 「アカウント 7K3M-92QD の 1 か月の上限（0〜10）［ 3 ］ 全体の上限は変わりません。」［保存］ |
| 停止 | 「このアカウントを停止しますか？ 全部の端末でログアウトし、新しく作れなくなります。見ることと、アカウントを消すことはできます。」理由［　］［やめる］［停止する］ |
| 削除 | 「このアカウントと家系図 4 件を消します。**元に戻せません。** 続けるには番号を入れてください。」［　］［やめる］［消す］ |
| 自分・管理者を消そうとした | 「管理者のアカウントは、この画面から停止・削除できません。」 |
| 費用の注記 | 「件数と時間からの見込みです。請求額ではありません。」 |
| 空 | 「対応が要ることはありません。」「操作の記録はまだありません。」 |
| 時間切れ | 「管理画面の時間が切れました。もう一度確かめてください。」 |
| 失敗 | 「変更できませんでした。何も変わっていません。」結果が分からない時は「結果を確かめられませんでした。画面を読み直してください。」 |

- **天井（全体は `invite` 15・一般公開 50、1 人 10）と費用の上限は、画面から変えられない。** コードに固定し、上げるには PR と費用の確認が要る。天井は画面・アカウントの Worker・台帳の 3 か所で見る。D1 の表には書かない（表を作り直さずに変えられるように）。1 人の上限を上げても、全体の上限は超えない。
- 削除した人は、同じ Google アカウントでまた作れる。悪用を止めたいときは、削除ではなく停止を使う。停止は、本人がアカウントを消して作り直しても残る。
- 費用は、生成の件数・時間・メモリからこちらで計算する。請求の正しい値は Cloudflare の画面で見る。

### 10.5 管理者は他人の家系図を開けるか（D-58-16）

| 案 | 評価 |
|---|---|
| a. いつでも開ける | ✕ 「本人だけ」の約束と合わない |
| ★ **b. ふだんは開けない。例外だけ、記録して開ける** | 件数と状態で日々の管理はできる。権利者の依頼と不具合の報告には、中身を見ないと答えられない |
| c. 画面からは絶対に開けない | 例外のたびに D1・R2 を直接開くことになり、かえって記録が残らない |

**例外の形**: 理由を 2 つから選ぶ（「削除の依頼」「本人からの不具合の報告」）→ 受付の番号を入れる → パスキーで確かめる → **その 1 件だけ**を 30 分、見るだけ。

- 不具合の報告では、本人が自分の画面の「この家系図の問題を知らせる」で出した番号が無いと開けない。この報告の口は、見られてよいことを本人に確かめる: 「調べるために、管理者がこの家系図を開きます。」
- 開くと記録し、本人の家系図に「◯月◯日、削除の依頼を調べるため、管理者がこの家系図を開きました。」と出す。
- 一覧・検索・まとめての書き出しは作らない。論文の ID から対象を探す道具（§8.6）は、結果の番号と件数だけを返し、利用者は返さない。

### 10.6 操作の記録

- 残すもの: 日時、管理者の番号、操作、相手のアカウント番号か結果の番号、理由、前と後の値、成否。テーマ名・表示名・IP は入れない。管理画面に入ったこと、確かめの失敗、役の変更も残す。
- **記録できなければ、操作もしない。** D1 の中で終わる操作は、記録と同じ 1 回のまとまりで書く。ほかの Worker に頼む操作は「始めた」を先に書き、後で結果を足す。
- 画面にも API にも、直す・消す口を作らない。D1 の決まり（trigger）で、更新と、1 年に満たない行の削除を断る。
- D1 を直接触れる人は、それでも消せる。毎日 1 回 R2 へ写しを置き、バケットの鍵（bucket lock）で 1 年は消せないようにする。ただし Cloudflare の管理者は、その鍵も外せる。完全には防げない。

### 10.7 今の運用者トークンの操作をどうするか

| 今の操作 | これから |
|---|---|
| `theme-route` の `state`（台帳・遮断器を見る） | 今の口は画面の外に残し、非公開の番号を断る。管理画面は、非公開の台帳を見る**別の口**を使う（番号と符号だけ。slug も出さない） |
| `breaker_open`・`breaker_close` | 同じ。管理画面が動かすのは、非公開用の遮断器 |
| `mark_stuck`・`close_row`（止まった行の始末） | 同じ。管理画面の「止まった生成を終わらせる」は、非公開の台帳だけに効く |
| 受付の停止と再開（KV `accepting`） | 非公開の依頼の分は管理画面（D1 の `settings`）。**古い公開の受付の鍵は画面に出さず、閉じたまま** |
| 1 人の上限、停止、削除 | 新しく管理画面に作る |
| `release`（canary を放す） | 画面の外。公開の道と一緒に無くなる |
| `fresh`・`fresh_drop`、`pat_check` | 画面の外。見本と GitHub だけに関わる |
| Publisher と `publisher-jobs` の全部（公開・戻し・影の練習） | 画面の外 |
| スイッチ `accounts`・`admin`、配備、秘密の値、D1 の復元、役の変更、見本の取り下げ | 画面の外。画面が乗っ取られても届かない所に置く |

**トークンはブラウザに渡さない。** 管理画面の口は、service binding で今の Worker の「許した操作だけの入口」を呼ぶ。トークンの道は、画面が壊れた時の予備として残す。

## 11. 進め方

PR 1〜3 などアカウントの分は、`accounts` が `off` の間は本番の動きを変えない。4b-1・5a・5b は今動いている仕組みに触れ、develop への merge で本番に配備されうるので、別に守る。4b-1 は専用のスイッチ `cost_permit`（`off` → `record` → `enforce`）を持ち、初めは `off`。`record` は数えるだけで断らない。非公開の生成は `enforce` の時だけ動く。5a と S1 は非公開の生成だけの新しい形として足し、公開の道の土台は今の develop の先端のままにする。

`accounts` の値は `off` → `owner`（オーナーだけ）→ `invite`（名指しした人）→ `on` と、戻す時の `read-only`。無い・読めない・知らない値は `off`。

| PR | 中身 | 先に要るもの | 戻し方 | 大きさ |
|---|---|---|---|---|
| 1 | アカウントの Worker の骨組み、D1 の表と migration（§5.7・§5.8）、スイッチ、配備の手順。公開の URL なし | 配備には D1・R2 の作成の承認。コードと手元の試しは先にできる | Worker を消す。ほかに影響なし | 中 |
| 2 | Pages Function の入口と `_routes.json`、Host の確かめ。`off` では「使えません」だけ | 1 | revert。静的なサイトは独立 | 小 |
| 3 | Google のログイン（§4.2・§4.3）、セッション、ログアウト、アカウントの削除、**退会の控えを R2 に写す仕事** | 2、オーナーの手順 2・3 | `off` | 大 |
| 4 | 持ち主の確かめつきの読み取り、一覧、1 件の削除。見本の写しで試す | 3 | `off` | 中 |
| 4b-1 | **費用の許し**（§7.2）: Container を起こす全部の道（練習・拡張・定期も）が許しを取る。スイッチ `cost_permit`（初めは `off`） | #1187 の 1・2。アカウントは要らない | `cost_permit` を `record` に戻す（非公開の生成は止まり、見本の定期の仕事と練習は今までどおり動く） | 中 |
| 4b-2 | **件数**: `charges` と 1 人の上限 | 3 | 上限を 0 にする | 小 |
| 5a | 検査の土台を image に固定（§8.2）。非公開の生成だけの新しい形。**コードは入れた（#1202。入口は無い）**。S1 で残った待ちの確かめ（1 秒ごと）も一緒 | アカウントは要らない | revert | 中 |
| 5b | **非公開専用の台帳と見回り**（§5.4）。今の口が `private-` を断る。全体の件数。**コードは入れた（#1203。入口は閉じたまま、クラスの登録は 5c、§5.4）** | 4b-1。アカウントは要らない | 入口を閉じる | 中 |
| 5c | 台帳のクラスの登録（それだけを先に配備、runbook）、非公開の R2 への保存、正規の題名、テーマ名の跡の始末（§6.3）、持ち主のいない結果の掃除。Publisher と GitHub の手は渡さない。**検査の形につなぐ時の条件は、表の下** | 4・4b-2・5a・5b | 生成の入口を閉じる | 中 |
| 6 | 画面: ログイン、依頼、待つ、一覧、閲覧、削除。公開の Issue への導線なし | 作るのは見本のデータで先にできる。つなぐのは 3・4・5c | revert | 大 |
| 7 | 使い回し、DB の週 1 回の書き出し | 5c | 使い回しを切る | 小 |
| 8 | 拡張の非公開版（S3・S4 を含む）。台帳に `expanding` を足す（§5.4） | 5c、#1184 の 2。**いちばん遅れやすい** | 初版のまま見せる | 中 |
| 9a | **管理画面 1**（§10）: パスキー、短いセッション、操作の記録、役を付ける命令。別のスイッチ `admin`（初めは `off`） | 3・4b-2 | `admin` を `off`。利用者の画面は動き続ける | 中 |
| 9b | 管理画面 2: 見る画面 | 9a | 同じ | 中 |
| 9c | 管理画面 3: 変える操作（停止・上限・削除・受付）と、例外の閲覧 | 9b | 同じ | 中 |
| 10a | **`invite` の前に要るもの**: 説明文の公開、メールの窓口、削除依頼の道具と論文・著者の止める一覧、復元と漏えいの手順書と 1 回の練習、独自ドメインへの切り替え。パスキーの本番の登録は、ドメインの切り替えの後に行う | 3〜7・9c | 1 つずつ revert | 大 |
| 10b | 見張り、公開の後の手直し | 10a | revert | 小 |
| 11 | 30 日の後: 使わない公開の道と Publisher を外す | `on` から 30 日 | revert | 大 |

- **5c の条件**（5a の検査の形 `privateForm` につなぐ時。どれか 1 つでも欠けたら始めない）:
  1. **22 テーマとの重複を、いちばん先に断る。** 受付で、土台の写しでなく最新の一覧と比べる。同じ名前のテーマが土台にあると、その公開のテーマの付属のファイルが非公開の結果に混ざるため。
  2. **A は `candidate` の形で起こす**（検査前の候補を書くだけ）。非公開の検査は、それ以外の入力を断る。
  3. **A と V の両方に、image の commit を T として渡す。** develop の先端は渡さない。A と V の image が違う commit なら始めない。V は自分の image の commit と違う T を `code_drift` で断る。ただし、自分の commit を確かめるのは V だけなので、T に加えて、A と V が報告する image のコードの印（`image_code`）も比べ、違えば結果を捨てる。
  4. **最新の止める一覧を見る**: 受付と、保存の直前。image の中の写しは使わない（読むときの確かめは §8.6）。
  5. 保存するのは `paperpilot-private-result-v1` だけ。作り直しの縮みの確かめ（§8.1）も、保存の前に行う。
  6. **計算の種類（CPU）が合わない機械に当たった時のやり直しを作る。** A が終了の番号 9 で止まり、`int8Kernel` が `x64-vnni` でない時は、A と V を新しい生成の番号でやり直す。回数は小さい決まった上限まで。件数と費用の取り置きは、初めの 1 件の中で使う。理由の符号は分け、遮断器の失敗に数えない。全部の回がこれで止まったら、件数を戻す。
  7. **テーマ名を、ログと保存先に残さない**（§6.3 の続き）。今の V の出力（`runVerify`）をそのまま使わない。ログとエラーの文にテーマのフォルダーの場所を出さない。`gate.json` と候補を影のバケットに置かない。R2 の鍵に slug を入れない。目印のテーマ名で 1 件を流し、ログ・鍵・付加情報・台帳の行のどこにも出ないことをテストで見る。
  8. **古い規則で作らない。** develop の関門のコードの組（ずれの集合）が image と違う間は、新しい非公開の生成を断る。または、配備が終わるまで入口を閉じるスイッチを持つ。土台を image に固定すると、関門を直しても、配備までは直す前の規則で合格するため。
  9. **合格なのに結果（`privateResult`）が無い時は、失敗として扱う。** 今のコードは、結果を作る時の誤りをログに書くだけで、判定は合格のまま。
  10. **結果に、そのテーマの行と規則の版を足す。** 今の結果には集計が無く、木も終わると消えるので、画面に出す品質と件数の 1 行（§8.1）と、目録に要る規則の版・生成の番号（§8.3）が残らない。関門を通った木から、自分の slug の行をちょうど 1 行だけ読み、`rules_version` と一緒に結果へ入れる。生成の番号は呼ぶ側が足す。ほかのテーマの行と、集計のファイルは入れない。
  11. **関門の周りの守りのテストを残す。** 外への通信を閉じられない、関門のコードが image の記録と違う、時間切れ、候補の中身が違う、の 4 つは、非公開の形でも判定を出さない（`privateGate1202.test.ts`。#1202 で入れた）。`privateForm` を呼ぶコードは、このテストが develop に入った後に足す。
- 費用の許し（4b-1）と件数（4b-2）は、必ず 5c より前に入れる。許しの無い生成の道を 1 日も作らない。
- **オーナーの手順を待たずに始められるもの**: #1187 の 1・2、4b-1（スイッチは `off`）、5a（非公開の生成だけの形）、4b-1 の後の 5b、PR 1 のコードと手元の試し（配備しない）、PR 6 の画面（見本のデータ。今のサイトからはつながない）、説明文の下書き。D1・R2 の作成、Google のログイン、アカウントの Worker の配備、S5（D-58-27）は待つ。
- `role` の欄は PR 1 から表に入れるが、PR 9a までは `admin` を使う口が 1 つも無い。
- PR 5a〜5c と S1・S4・S5（拡張で使うなら S2 も）は検査のコードの組に触れうる。merge の後に Container の配備が要るので、まとめて行う。
- 日本語でのテーマ名の入力は、この表に入れない別の仕事（§3.3）。

**戻し方**

- `invite` か `on` から戻す時の**ふつうの戻し先は `read-only`**。見る・書き出す・消す・ログアウト・退会はでき、新しい生成だけが止まる。
- `off` は、**他人の物が見えた疑いがある時**に使う。家系図は一時的に見えなくなる（消えない）。
- **非公開の依頼を公開の道へ流すことは、どの戻し方でも絶対にしない。** image が壊れて数日かかる時も GitHub では作らず、§3.5 の文を出す。

**進む線**

| 段 | 進む | 止める |
|---|---|---|
| `owner`（pages.dev、10 件） | 2 つの Google アカウントで互いの物が 1 つも見えない。GitHub・公開の Issue・ログにテーマ名が無い。5 件の生成で見えるまでの中央値が 270 秒以下 | 1 回でも他人の物が見える → すぐ `off` |
| `invite`（独自ドメイン、15 件・$6） | **始める前に**: 説明文の公開、§6.4 の確認、運営者の氏名・住所の示し方、メールの窓口、削除依頼の道具、復元と漏えいの手順書と 1 回の練習、独自ドメインへの切り替え、管理画面と、停止・削除の練習。**続ける線**: 14 日で権限の誤り 0、費用が見込みの 1.2 倍以内、削除が説明どおり | 費用か件数の数え違い → `read-only` |
| `on`（50 件・$10） | 費用の数え方を 1 か月の使用量と比べて確かめ、拡張のメモリ・CPU と外の API の余裕を測り、50 件・$10 の組へ PR で移す。拡張が動く | 費用が見込みの 1.2 倍を超える → `read-only` |

### 11.1 脅威と守り・テスト

| 脅威 | 守り | テスト |
|---|---|---|
| ID を替えて他人の家系図を読む | 全部の読みに `user_id` の条件 | 2 人の利用者で全部の口を総当たり。待ち・作成中・失敗・完成・停止のどの段でも、他人の番号と無い番号の答えが同じ。条件を外した変異で必ず落ちる |
| CDN やブラウザの写しから漏れる | `no-store`、Cache API を使わない | 全部の答えのヘッダーを固定。ログアウト後に「戻る」で見えない（画面の写しから戻った時も） |
| cookie を盗む | `HttpOnly`・`__Host-`、表にはハッシュ | 表の値で入れない。ログアウト後の cookie が使えない |
| 画面に仕込まれたコード（XSS） | 今の CSP と、JSON を文字として描く形。外部の JS を足さない | テーマ名・論文名に HTML を入れた e2e |
| ほかのサイトからの操作（CSRF） | `Origin` ほか 3 つ | それぞれが欠けた要求とプレビューの origin を断る |
| ログインのすり替え | `state`・`nonce`・PKCE、1 回で使い切る番号、戻り先は固定の一覧 | 1 つずつ壊す。別の目的・2 回目・別の人・違う `aud`・RS256 でない署名・外の URL への戻りを断る |
| 古い配備の URL から入る | Host が正規の 1 つでなければ断る | `<hash>` の URL と別の Host で、全部の口が断る |
| ログインの口への連打 | IP ごとの上限 | 31 回目を断る。ヘッダーで IP を名乗っても変わらない |
| ハッシュの鍵が違う・替わった | 確かめ値。合わなければ止める | 違う鍵で、ログインも作成も 0 件。版を上げても人・件数・停止が移る |
| 結び直しで乗っ取られる | ふだんは閉じる。事故の前のセッションだけ、1 回 | 閉じている時・事故の後のセッション・2 回目を断る |
| 生成の側から持ち主が漏れる | 番号とテーマ名しか渡さない | 渡す型を固定。R2 の目録・ログに利用者の欄が無い |
| 古い公開の道へ流れる | 非公開の生成に GitHub・Publisher の手を渡さない | 束の検査で import を禁止。失敗を全部起こして、GitHub への書き込みが 0 回 |
| **今の見回りが、非公開の依頼を GitHub へ渡す** | 専用の台帳と見回り（§5.4） | 非公開の依頼を各段で 10 分以上黙らせ、今の見回りを回しても、GitHub への要求が 0 回。公開の口に `private-` の番号と同じテーマ名を送っても、答えが変わらない |
| **画面のリンクからテーマ名が公開される** | 公開の Issue への導線を出さない（§3.3） | `/my/`・`/my/lineage/`・非公開の依頼欄に、テーマ名を含む外部へのリンクが 0 本 |
| 結果が消えずに残る | 初めから「持ち主なし」と数え、24 時間以内に消す | 作成中の取り消し・退会・版の入れ替えの後、D1 と R2 に 0 件。途中で落としても次の掃除で消える。**1 件を作って消した後、D1 の全部の表に、その人とテーマ名を結ぶ行が 0 件。件数の番号と家系図の番号が、同じ行にも、たどれる行にも無い**。削除と完成が同時でも、消した家系図が戻らない |
| 外した引用文が、次の生成で戻る | 論文・著者の止める一覧を 3 回見る | 止めた後、前の結果が見えず、新しい結果にその文が無い |
| ほかの人の打ち方が見える | 正規の題名だけを共有する | 2 人が違う打ち方で頼み、互いの文字が画面とファイルに無い |
| テーマ名がログや公開の Issue に出る | 符号だけを出す | 目印のテーマ名で 1 周し、全部の出力を検索 |
| 1 人の上限をくぐる | 件数を 1 文で数える。削除後も残す | 同時の 20 依頼で 3 件だけ通る。退会して作り直しても、掃除の後も、件数も停止も戻らない。同じ件数を 2 回戻せない。画面の残り件数を書き換えても断る |
| 全体の上限をくぐる | 台帳の 1 回の操作 | 違う人の同時 20 依頼で、上限ちょうどで止まる。断られた人の件数は減らない |
| 費用が上限を超える | 起こす前の取り置き。許しの無い起動を作らない | 練習・拡張・定期も足される。上限の 1 セント手前で断る。Container と外の API の呼び出しが 0 回。起動の口の一覧が、許しを取る口と一致する |
| 上限の確かめが壊れて素通りする | 分からない時は断る | 表・台帳・設定・単価・鍵の確かめ値を 1 つずつ壊し、全部断る。GitHub へ流れない |
| 管理者が上げすぎる | コードの天井 | 天井＋1・11・負の数・小数・空を、画面・Worker・台帳で断る。費用の上限で届かない件数を断る。費用の上限を変える口が無い |
| 上限の時に、作った物まで見えなくなる | 読む道は上限を見ない | 3 つとも達した状態で、一覧・閲覧・書き出し・使い回し・退会ができ、件数が動かない |
| 開く日時がずれる | サーバーが UTC の月で計算する | 月末・年末・うるう年の 2 月、JST の 1 日 8:59 と 9:00 |
| わざと失敗して枠を使い切る | 戻すのは月 3 回まで | 4 回目の失敗で件数が戻らない |
| 運営者のアカウントが乗っ取られる | Cloudflare・Google・GitHub の 2 段階認証、表の書き出しをしない。**最後の守りなので、破られると画面の守りは効かない** | 手順書と、年 2 回の確認 |
| 一般の利用者が管理者になる（権限の引き上げ） | 役は D1 だけで見る。画面から役を変える口を作らない。受け取る欄を名指しする | 一般・停止中・役を外した人・ログインなしで、**管理の口を全部**総当たりし、全部同じ 404。要求・cookie に `role: admin` を入れても変わらない。確かめを外した変異で必ず落ちる |
| 役を外した後も、古い画面で操作できる | 要求ごとに今の役を見る | 画面を開いたまま役を外し、次の 1 回で断る |
| 管理者のふつうの cookie が盗まれる | パスキーと短いセッション | 30 日のセッションだけでは入れない。15 分・1 時間・5 分の期限。別の操作への使い回しを断る |
| 新しいパスキーを勝手に登録される | 画面の外のコードか、1 つ目での確かめ | コードの使い回し・期限切れ・別の人の番号を断る |
| 管理者がいなくなる | 命令と表の決まりの両方 | 1 人の時に外す・止める・消すを断る。2 人が同時に外し合っても 1 人残る。`REPLACE` でも消えない |
| 管理者が中身をのぞく | 例外の許しと記録、本人への知らせ | 許しなし・別の 1 件・30 分後を断る。一覧の答えにテーマ名と表示名が無い |
| 記録を残さずに操作する | 記録と同じまとまり | 記録の書き込みを失敗させ、操作も起きない |
| 利用者の入力で管理画面が壊される | 番号と符号だけを文字として描く | 表示名・理由に HTML を入れた e2e |
| 復元で、消した人が戻る | 控えの当て直しと全員のログアウト（§5.9） | 練習用の D1 で、退会・ログアウト・役を外した・停止した・停止を解いた後に戻し、全部が今の状態になる。戻した DB に古い管理者しかいない場合も |
| 表の変更で行が消える | 親の表を作り直さない、印を控える | 前の版のデータに当て、行の数が変わらない |
| 書き出しから漏れる | 非公開のバケット、27 日、セッションを除く | 書き出しにセッションと登録コードが無い。期限を過ぎたものが無い |
| Google が使えない | 見本は独立。セッションがある人は見られる | Google の答えを止めた e2e |

## 12. オーナーだけができること

順番に 1 つずつ。秘密の値は**チャットに貼らない**。

| # | いつ | すること | 場所 |
|---|---|---|---|
| 0 | 今 | §2 の (a) を承認する（受付を止める） | この PR か #1188 に「★で」 |
| 1 | PR 1 の配備の前 | D1 と R2 を作ることを承認する（本番用・練習用の D1 と、結果用・書き出し用の R2。作業はこちらでできる見込み。追加の料金なし） | — |
| 2 | PR 3 の前 | Google のプロジェクトを作る（練習用と本番用の 2 つ）。種類は **External**。**Personal は選ばない**（自分しか入れず、後で変えられない） | [概要](https://console.cloud.google.com/auth/overview) → [Branding](https://console.cloud.google.com/auth/branding)・[Audience](https://console.cloud.google.com/auth/audience) |
| 3 | 同じ | 「Create client」→「Web application」。戻り先は、`owner` の試験では `https://paperpilot.pages.dev/api/account/callback/google`。**秘密の値は作った時しか見られない** | [Clients](https://console.cloud.google.com/auth/clients) |
| 4 | 同じ | 秘密 3 つ（クライアントの ID・秘密・ハッシュの鍵）を Worker に登録し、ハッシュの鍵を**別々の 2 か所**に控える（パスワード管理と、紙などのオフライン） | [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages) → アカウントの Worker → Settings → Variables and Secrets |
| 5 | PR 9a の前 | Cloudflare・Google・GitHub の 2 段階認証を確かめる | 各アカウントの設定 |
| 6 | `invite` の前 | **独自ドメインへ移ることを承認し**、DNS を 2 件足す。Google の戻り先を新しいドメインに替え、ドメインの持ち主の確認をする | [DNS](https://dash.cloudflare.com/?to=/:account/:zone/dns/records)（手順は #490）、[Clients](https://console.cloud.google.com/auth/clients)、[Search Console](https://search.google.com/search-console) |
| 7 | 6 の後 | 自分のアカウントを作り、アカウント番号を伝えて、最初の管理者にすることを承認する。その後、パスキーを 2 つ登録する | 新しいドメインの `/account/`、次に `/admin/`（どちらもこれから作る） |
| 8 | `invite` の前 | メールの窓口を用意する（独自ドメインの転送で作れる） | Cloudflare → Email Service |
| 9 | `invite` の前 | 氏名・住所の示し方と §6.4 を、専門家か[個人情報保護委員会](https://www.ppc.go.jp/)の相談窓口に確かめる。説明文を承認する | — |
| 10 | `invite` の前 | 本番用の Google を「Publish app」にし、ブランドの確認を出す | [Audience](https://console.cloud.google.com/auth/audience)・[Branding](https://console.cloud.google.com/auth/branding) |
| 11 | `on` の前 | 1 か月の実際の費用を見て、50 件・$10 の組へ移ることを承認する | [Billing](https://dash.cloudflare.com/?to=/:account/billing) |

## 13. 決めること

| ID | 問い | 選択肢 | 推奨・状態 |
|---|---|---|---|
| **D-58-1** | 今後作る家系図をだれが見られるか | 作った本人だけ。アカウントに残し、全体には公開しない | **決定済み**（オーナー、2027-01-02） |
| **D-58-2** | 公開中の 22 テーマ | 見本として公開のまま | **決定済み**（同上） |
| D-58-3 | ログインの方法 | ★ a. Google だけで始める / b. Google とメールの確認コード / c. Google と GitHub / d. パスキー | a。預かる情報と費用が最少。b は独自ドメインとメールの窓口の後に足せる（§4.1） |
| D-58-4 | 同じ origin にする方法 | ★ a. Pages Function。`owner` は pages.dev、**`invite` の前に独自ドメインへ** / b. 独自ドメインを先に / c. 今の API に cross-site の cookie | a。試験はドメインを待たない。後で移ると全員がログインし直しになるので、招く前に移る。c は使わない |
| D-58-5 | アカウントのコードの置き場所 | ★ a. 公開の URL が無い別の Worker / b. 今の Worker に足す | a。個人の表に触れるコードを小さくする |
| D-58-6 | メールアドレスを保存するか | ★ a. しない / b. 通知のために同意をもらって保存 | a。できあがりの通知も、漏えいの時の個別の連絡もできない |
| D-58-7 | 検査の土台 | ★ a. image の commit に固定 / b. 今と同じ develop の先端 | a。ずれで失敗しない。止める一覧は image の写しでなく、いつも最新を見る |
| D-58-8 | 同じテーマの使い回し | ★ a. すぐ見せ、説明に書く / b. わざと待たせて隠す / c. 毎回作る | a。c は全体の上限をすぐ使い切る。説明文は §6.5 の長い方 |
| D-58-9 | 1 人の 1 か月の上限 | ★ a. 3 件 / b. 1 件 / c. 5 件 | a。一般公開の 50 件で 16 人分。5 件だと 10 人で埋まる |
| D-58-10 | 作るのにログインを必須にするか | ★ a. 必須 / b. ログインなしでも作れる | a。持ち主が無いと D-58-1 を守れない |
| D-58-11 | 保存の期間 | ★ a. 持ち主なしの結果は 24 時間以内に消す、使わないアカウントは 24 か月 / b. 持ち主なしの結果を 30 日残す / c. 消すまでずっと | a。b だと、消した後も最長 60 日ほどテーマ名が残る |
| D-58-12 | 一般公開の前に拡張を要るとするか | ★ a. 要る / b. 初版だけで始める | a。b は 18〜28 論文の小さい図だけになる |
| **D-58-13** | **アカウントができるまでの受付（§2）** | ★ **a. 止める** / b. 公開のまま、はっきり知らせる | **a。今すぐ決めてほしい。** b は D-58-1 と食い違う |
| D-58-14 | 運営者の氏名・住所の示し方 | a. 載せる / b. 求めに応じて答える / c. 専門家の答えに従う | **★ を付けない。** 人と専門家の確認が要る。`on` ではなく **`invite` の前に**決める |
| D-58-15 | 画面に出す名前 | ★ a. 本人が決める表示名 / b. Google の名前を受け取って保存 | a。本名を預からない |
| D-58-16 | 管理者が他人の家系図を開けるか | a. いつでも / ★ b. ふだんは開けない。削除の依頼と不具合の報告だけ、記録して本人にも知らせる / c. 画面からは絶対に開けない | b |
| D-58-17 | 管理者の役の付け外し | ★ a. 画面の外の命令だけ / b. 管理者が画面から付ける | a。画面が乗っ取られても管理者を増やせない |
| D-58-18 | 管理者の確かめ直し | a. Google でもう一度 / ★ b. Google ＋ パスキー | b。登録はドメインを移した後 |
| **D-58-19** | アカウントの種類 | 一般の利用者と管理者の 2 つ | **決定済み**（オーナー、2027-01-02） |
| **D-58-20** | データベース | **Cloudflare D1**（Neon・Supabase と比べた） | **決定済み**（オーナー、2027-01-02）。今の $5 に込みで、30 日戻せて、個人の情報を持つ会社が増えない（§5.7） |
| D-58-21 | DB の書き出し | ★ a. Worker が週 1 回 R2 に書き、27 日で消す / b. D1 の書き出し API / c. Time Travel だけに頼る | a。編集できる鍵を増やさず、30 日の約束も守れる |
| **D-58-22** | ログインの作り方 | 外部の会社の確認を使い、自分たちの側で作る。パスワードは持たない | **決定済み**（オーナー、2027-01-02）。どの会社から始めるかは D-58-3 |
| **D-58-23** | 上限を設けるか | 1 人の件数・全体の件数・費用の 3 つ。サーバーで確かめ、分からない時は断る。できた家系図を開くことは数えない | **決定済み**（オーナー、2027-01-02）。値は D-58-9 と、D-58-24・25 の組 |
| **D-58-24・25** | 全体の 1 か月の件数と、費用の上限（プランの $5 込み）。**1 つの組**として決める | ★ a. `invite` は 15 件・$6、1 か月測った後の一般公開は 50 件・$10 / b. ずっと 15 件・$6 / c. 一般公開は 30 件・$7.50 | a。50 件の見込みは $5.64、止める仕組みの数え方で $6.08（2027-01-02 に計算し直し。時間切れが重なると件数の手前で止まる。§7.2）。b は 5 人で埋まる。額は #1187 の 1〜3 を入れた後の計算 |
| D-58-26 | 使い回しを件数に数えるか | ★ a. 数えない（別に月 30 件まで） / b. 1 人の件数にだけ数える | a。費用がほぼ無く、上限の後でも使える。b は「すぐ出たのに減った」と感じさせる |
| **D-58-27** | 途中の版を先に見せるか（§8.4） | ★ a. arXiv のページを読む前の版を、**途中の印を付けて**本人に見せる / b. 完成の版だけ見せる | a。見えるまでが短くなる。前の計算では 167 秒だが、**再計算が要る**（完成の版は約 253 秒）。**オーナーの確認待ち** |

迷ったら、D-58-14 のほかは全部 ★ で。

**先に答えてほしい 5 つ**

1. 今すぐ: アカウントができるまで、新しい依頼の受付を止めてよいか（★ 止める。22 テーマは見られるまま、いつでも戻せる）。D-58-13
2. 一般公開の時の上限: ★ 月 50 件・費用の上限 月 $10（見込みは約 $5.64）/ 月 15 件・$6（5 人で埋まる）。招待の間は 15 件で測る。D-58-24・25
3. 招待を始める前に、取得済みの独自ドメインへ移ってよいか（★ はい。後で移ると全員がログインし直しになる）。D-58-4
4. 運営者の氏名・住所の示し方を、招待の前に専門家へ確かめてもらえるか。D-58-14
5. 完成の前に、途中の印を付けた版を本人に見せてよいか（★ はい。どれだけ早くなるかは計算し直してから作る）。D-58-27

## 14. 確かめていないこと

- 秒数の見込みは、1 日・10 テーマの初版 18 件と、GitHub での拡張 4 件の記録から計算した。費用は #1187 の模型から出した。途中の版と拡張の改良の後の秒数・メモリは、速さの計画の訂正（2027-01-02）を受けて再計算が要る。非公開の道・拡張のメモリ・Worker から見た D1 の応答は測っていない（手元からの応答は #1205 で測った）。
- Google: `openid` だけで通るか。Google の方針は、自分が所有し確認済みのドメインの home page を求める。`owner` の試験だけ pages.dev で行い、`invite` の前に独自ドメインへ移る。
- 配備ごとの古い Pages の URL に、本番の binding が残るか。残る前提で、Host の確かめで断る。
- 正規の題名を生成に渡した時、今と同じ結果になるか。
- 月 50〜100 件で、OpenAlex・Semantic Scholar・arXiv の枠が足りるか。
- Pages Function を今の配備（作った成果物をそのまま出す形）に足すと、配備の証明や known-good の記録に影響しないか。影の preview では動いたが、本番では未確認。
- 土台を image の commit にした検査は、CI の image の中では何も変えずに通った（#1202）。本番の Container では動かしていない。
- Cloudflare の契約で、保存した個人データを「取り扱わないこととなっている」と言えるか。
- リポジトリを非公開にした後、今の削除依頼の窓口が外からどう見えるか。
- Cloudflare のメール送信の 1 日の上限と、送信の記録が残る期間。（D1 の trigger が §10.2・§10.6 の形で動くことは、#1205 で練習用の D1 で確かめた。）
- `/my/lineage/` などの新しい画面を足した時の、今の静的な書き出しへの影響。
- Cloudflare の請求の締め日。暦の月と違うと、1 回の請求に 2 か月分の超過が混ざりうる。取り置きの最悪の額（約 $0.39）も、拡張の時間の上限が決まったら計算し直す。
- 利用者の数と、同じテーマが頼まれる割合。使い回しの効き目は見積もれない。持ち主のいない結果をすぐ消すので、使い回せるのは今だれかが持つ物だけになる。

## 15. 出典（2027-01-02 に確認）

**ログイン**
- Google: [OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)、[OAuth の方針](https://developers.google.com/identity/protocols/oauth2/policies)、[Audience](https://support.google.com/cloud/answer/15549945)、[Clients](https://support.google.com/cloud/answer/15549257)、[審査が要らない場合](https://support.google.com/cloud/answer/13464323)、[審査の案内](https://support.google.com/cloud/answer/13463073)、[確認に要るもの](https://support.google.com/cloud/answer/13464321)、[Branding](https://support.google.com/cloud/answer/15549049)
- GitHub: [OAuth の流れ](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)、[アプリの作成](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)
- メール: [料金](https://developers.cloudflare.com/email-service/platform/pricing/)、[ドメインの準備](https://developers.cloudflare.com/email-service/get-started/send-emails/)
- パスキー: [Web Authentication API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Authentication_API)
- 外部: [Clerk の料金](https://clerk.com/pricing)、[Cloudflare Zero Trust の料金](https://www.cloudflare.com/plans/zero-trust-services/)、[Access の公開アプリ](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)

**Cloudflare と、比べた DB**
- 比べた DB: [Neon の料金](https://neon.com/pricing)、[Supabase の料金](https://supabase.com/pricing)
- 費用の上限の設定: [Spending limits](https://developers.cloudflare.com/workers/platform/spend-management/)、Container の[料金](https://developers.cloudflare.com/containers/platform/pricing/)
- 料金: [Workers](https://developers.cloudflare.com/workers/platform/pricing/)、[D1](https://developers.cloudflare.com/d1/platform/pricing/)、[KV](https://developers.cloudflare.com/kv/platform/pricing/)、[R2](https://developers.cloudflare.com/r2/pricing/)、[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- 動き: [D1 の Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)、[D1 の migration](https://developers.cloudflare.com/d1/reference/migrations/)・[書き出し](https://developers.cloudflare.com/d1/best-practices/import-export-data/)・[外部キー](https://developers.cloudflare.com/d1/sql-api/foreign-keys/)・[上限](https://developers.cloudflare.com/d1/platform/limits/)・[batch](https://developers.cloudflare.com/d1/worker-api/d1-database/)、R2 の[期限](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)・[鍵](https://developers.cloudflare.com/r2/buckets/bucket-locks/)、[D1 の読み取りの写し](https://developers.cloudflare.com/d1/best-practices/read-replication/)、[R2 の一貫性](https://developers.cloudflare.com/r2/reference/consistency/)、[Pages Functions の binding](https://developers.cloudflare.com/pages/functions/bindings/)・[経路](https://developers.cloudflare.com/pages/functions/routing/)、[Worker の route](https://developers.cloudflare.com/workers/configuration/routing/routes/)、[Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)、[Workflows の上限](https://developers.cloudflare.com/workflows/reference/limits/)、[DO の保存と復元](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)（復元の 30 日はレビューでの確認）

**安全**
- [Public Suffix List](https://publicsuffix.org/list/public_suffix_list.dat)、[第三者 cookie](https://developer.mozilla.org/en-US/docs/Web/Privacy/Guides/Third-party_cookies)、OWASP の [CSRF](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)・[セッション](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)
- [`no-store` と画面の写し](https://developer.chrome.com/docs/web-platform/bfcache-ccns)
- OWASP の [権限](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)、Google の[ログインのボタンの決まり](https://developers.google.com/identity/branding-guidelines)

**法律・規約**
- 個人情報保護委員会: [通則ガイドライン](https://www.ppc.go.jp/personalinfo/legal/guidelines_tsusoku/)、[外国にある第三者への提供編](https://www.ppc.go.jp/personalinfo/legal/guidelines_offshore/)、[Q&A](https://www.ppc.go.jp/personalinfo/faq/APPI_QA/)、[2026 年の改正](https://www.ppc.go.jp/personalinfo/legal/r8kaiseihogohou)。条文は [e-Gov](https://laws.e-gov.go.jp/law/415AC0000000057)
- 外部送信の決まり: [JIPDEC の講演レポート](https://jipdec.or.jp/library/report/20230308-02.html)（解説。一次資料は未読）。Q&A 7-53・7-54 と 2026 年の改正の中身も、検索で出た解説の引用で確かめた
- [Semantic Scholar の API 規約](https://www.semanticscholar.org/product/api/license)、[ODC-BY 1.0](https://opendatacommons.org/licenses/by/1-0/)、[arXiv の API 規約](https://info.arxiv.org/help/api/tou.html)

**リポジトリ**: 設計 51・54・56・57、`NOTICE.md`、`docs/policy/takedown.md`、`apps/api/src`、#570・#1158・#1184・#1187・#1188、PR #1185。
