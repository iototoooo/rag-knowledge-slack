# GitHub 公開前チェックリスト (案件7)

公開範囲: Public (予定) / リポジトリ名: `rag-knowledge-slack` (候補)

## 公開しないもの (Git 管理外)

| 対象 | 置き場所 | 除外方法 |
|---|---|---|
| 教材 (部署別サンプル文書 4 件・テスト質問 CSV) | `data/samples/` | `.gitignore` の `/data/` |
| 評価ログ・E2E の送信記録・実 API 評価の記録 | `.local/` | `.gitignore` の `/.local/` |
| API キー・Slack シークレット | `.env.local` | `.gitignore` の `.env*` (`.env.example` のみ例外) |
| 個人のメールアドレス | コミットの作成者情報 | GitHub の noreply アドレスでコミット |

テスト・E2E は公開用の自作サンプル (`fixtures/demo-corpus.ts`、架空) を使います。教材を使うテスト (3 件) は教材が無い環境では自動でスキップされます (公開リポジトリをそのまま clone してもテストは通る)。

## 公開前の確認

- [ ] `npm run check` (型チェック・lint・テスト・build・秘密情報チェック) が通る
- [ ] `git log --format='%an <%ae> | %cn <%ce>' | sort -u` に noreply アドレス以外が無い
- [ ] `git log --all --name-only --format= | sort -u` に `data/`・`.local/`・`.env.local` が無い
- [ ] README に「学習用の模擬案件」「未検証の範囲」が明記されている
- [ ] テスト・スクリプト・画面・設計書・README に教材由来の記述 (ファイル名・質問文・数値・文章) が残っていない (過去のコミットを含む)
- [ ] リモートを追加して push する前に、上記の結果を確認した (push は承認後に手動で行う)
