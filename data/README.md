# data/

このディレクトリのデータはコードの MIT ライセンスの対象ではありません。
**各レコードは、取得元のライセンスに従います。** 一覧と帰属表示の文面は
リポジトリ直下の [`NOTICE.md`](../NOTICE.md) にあります。

| パス | 中身 | 主な出典とライセンス |
|---|---|---|
| `published/<学会>/papers.json` | 学会カタログ（題名・著者・要旨・リンク）。各行の `source` が出典 | `arxiv`＝CC0、`openreview`＝CC0（メタデータ）、`acl_anthology`＝CC BY 4.0（帰属表示が必要）、`cvf`＝権利は著者に留保（要旨は R2-26 で除去予定） |
| `published/themes/`、`published/paper-details-v1/`、`published/lineage-*.json` | テーマ・学会の系譜、論文の詳細 | Semantic Scholar（ODC-BY 1.0）、OpenAlex（CC0）、arXiv（CC0） |
| `published/search-*`、`identity-aliases-v1.json`、`conferences.json` | 検索の索引、ID の対応表、学会一覧 | 上の各ソースから作った派生データ（各ソースのライセンスに従う） |
| `published/themes/<slug>/new-papers.json`・`feed.xml` | テーマの「新着」（系譜の論文を 2 本以上引用する新しい論文）と Atom フィード（R4-3） | OpenAlex（CC0） |
| `published/themes/<slug>/code-links.json`、`state/hf-papers/` | 「コード」「HF」のバッジ（リポジトリ・★・モデル等の件数）と、その取得キャッシュ（R4-3） | Hugging Face Papers の API（件数と URL のみ。HF の自動要約は保存しない）、`config/paper_repos.json` |
| `state/lineage-cache/` | Semantic Scholar API の応答のキャッシュと分類のキャッシュ | S2 のファイル（`citations_*`・`references_*`・`paper_*`・`search_*` ほか）は Semantic Scholar（ODC-BY 1.0）。それ以外（arXiv HTML の引用文、PaperPilot の分類、DBLP、Crossref、GitHub、内部状態）はファイルごとに NOTICE.md §2.3 |
| `inputs/` | 収集した一覧（CSV・JSON・要約） | 取得元（arXiv・OpenReview・ACL Anthology・CVF など）に従う |
| `config/` | PaperPilot の設定（別名、除外リストなど） | コードと同じ MIT |

## 公開を止めるテーマの一覧（`config/theme_suppressions.json`）

取り下げたテーマを、もう一度依頼・公開できないようにする一覧です（設計 57 §19.9.10）。
1 行は slug の sha256 と日付だけ。名前と理由は書きません（ほかの欄があると、公開が止まります）。

```json
{ "slug_sha256": "<64 桁>", "date": "2026-12-30" }
```

- sha256 は、`printf %s "<slug>" | shasum -a 256` で作ります。
- **1 つのテーマに 2 行足します**: slug そのもの（`a-b`）と、ハイフンを抜いた形（`ab`）。
  1 行目だけだと、つなげて書いた依頼（`ab`）を止められません。
- ただし、残す公開済みのテーマの slug がつなげた形（`ab`）とちょうど同じなら、2 行目は足しません。
  足すと、そのテーマの更新も止まり、それを含むまとめての作り直しも全部断られます。
- 末尾の s の違いと、`config/theme_aliases.json` で同じになる名前は、自動で止まります。
  それ以外の言い換えは止まりません。sha256 から元の名前は読めませんが、推測した名前の照合はできます。
- テーマのファイルを消すのと同じ PR で足します。戻すときも PR で行を消します。

## Semantic Scholar のデータ（ODC-BY 1.0）

> This directory contains information from the Semantic Scholar Academic Graph
> and API, which is made available under the ODC Attribution License
> (ODC-BY 1.0): https://opendatacommons.org/licenses/by/1-0/
> Kinney et al., "The Semantic Scholar Open Data Platform", 2023
> (arXiv:2301.10140).

公開している JSON の schema（`schemas/*.schema.json`）は追加のフィールドを
許さないため、ライセンスの表示は JSON の中ではなく、このファイルと
`NOTICE.md` に置いています。

## 削除・訂正の依頼

要旨・引用文・著者名の非表示や訂正は、公開の Issue ではなく
[非公開の報告](https://github.com/taichiiiiiiii/automatic-paper-search/security/advisories/new)で受け付けます。手順は
[`docs/policy/takedown.md`](../docs/policy/takedown.md)。
