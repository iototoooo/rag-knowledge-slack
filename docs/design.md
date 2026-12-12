# 案件7 設計書: RAG ナレッジ検索 + Slack 連携ボット

学習用の模擬案件。第1段階 (基盤・取り込み・RLS)、第2段階 (出典付き回答・該当なし判定・Slack 非同期処理・監査・差分同期)、第3段階 (Web 検索画面) の設計をまとめる。
ローカルのモックで検証済み。実 API は Claude (Haiku 5.5) による少数の回答品質評価 (4 回、11 章) のみ。Slack / Supabase クラウド / SharePoint には未接続。
運用・ガバナンスの手順は [operations.md](operations.md)・[governance.md](governance.md)・[sharepoint-sync.md](sharepoint-sync.md) を参照。

## 1. 全体構成

```
SharePoint ──(月次 delta 同期 / 次工程)──▶ 取り込みバッチ (service_role)
                                           │ 抽出 → メタデータ → 節チャンク → 埋め込み
                                           ▼
                                  Supabase Postgres + pgvector
                                  documents / document_chunks (RLS)
                                           ▲
Web 画面 ─▶ /api/ask ─▶ サーバー側認証 (ローカル: 署名付き開発セッション / 本番: SSO は次工程) ─┐
Slack ─▶ /api/slack/events ─▶ 署名検証 ─▶ キュー ─▶ ワーカー ─▶ Slack ID → 社内ユーザー解決 ─┤
                                           ┌───────────────────────────────────────────────┘
                                           │ 短命JWT (sub=社内ユーザーID) を発行
                                           ▼
                           authenticated ロールで match_document_chunks (RLS 適用)
                                           │ 0件 → 「該当情報が見つかりませんでした」(Claude 呼ばない)
                                           ▼
                           回答生成 (Claude 構造化出力 / ローカルはモック)
                                           │ 引用・出典番号・数値をサーバーで検証
                                           ▼
                           出典付き回答 or 「該当情報なし」 → 監査ログ
```

| 層 | ファイル |
|---|---|
| スキーマ・RLS・検索関数 | `supabase/migrations/0001_init.sql` |
| ローカル用 Supabase 互換 shim | `supabase/local/shim.sql` (本番には適用しない) |
| 抽出 (PDF: unpdf / Word: mammoth / MD) | `src/lib/ingest/extract.ts` |
| メタデータ | `src/lib/ingest/metadata.ts` |
| チャンキング | `src/lib/ingest/chunker.ts` |
| 取り込みバッチ・差分判定 | `src/lib/ingest/run.ts`, `source.ts`, `pipeline.ts` |
| 権限コンテキスト | `src/lib/db/types.ts`, `local.ts`, `src/lib/auth/user-token.ts` |
| 検索・回答・監査ログ | `src/lib/rag/*.ts`, `src/lib/db/repository.ts` |
| 回答生成 (Claude / モック切替) | `src/lib/rag/generation.ts`, `generator-factory.ts`, `evidence.ts` |
| 回答・出典の検証 | `src/lib/rag/verify-answer.ts` |
| Slack 受信・キュー・ワーカー・送信 | `src/lib/slack/*.ts`, `src/app/api/slack/{events,worker}/route.ts` |
| Web 検索画面・質問 API | `src/app/page.tsx`, `src/app/_components/search-app.tsx`, `src/app/api/ask/route.ts` |
| Web 認証 (ローカル開発用切り替え) | `src/lib/web/auth.ts`, `src/lib/local/dev-users.ts`, `src/app/api/dev/session/route.ts` |
| 管理処理 (強い権限) | `src/lib/admin/access.ts` |
| SharePoint 差分同期 (transport 注入式) | `src/lib/ingest/sharepoint.ts` |
| ローカルモック環境 | `src/lib/local/runtime.ts`, `scripts/e2e-local.ts` |
| Recall@5 評価 | `src/lib/eval/recall.ts`, `scripts/local-eval.ts` |

## 2. データモデル (必要最小限)

| テーブル | 用途 | 利用者 (authenticated) | service_role |
|---|---|---|---|
| departments | 6部署マスタ | 参照可 | 全権 |
| user_departments | 利用者の所属と機密度上限 (権限の唯一の根拠) | **自分の行のみ参照** | 全権 |
| documents | 文書メタデータ (部署・機密度・作成年・客先・ハッシュ・状態) | RLS で参照 | 全権 |
| document_chunks | 本文チャンク・節名・ページ・embedding(384) | 親文書が見える場合のみ | 全権 |
| slack_user_links | Slack (team, user) → 社内ユーザー | **不可** | 全権 |
| ingestion_runs / ingestion_log | 同期実行と delta token / ファイル単位結果 | 不可 | 全権 |
| query_logs | 監査ログ (追記専用トリガー) | 不可 | insert のみ実質可 |
| slack_event_queue | Slack イベントのキュー (event_id 一意) | 不可 | 全権 |
| conversation_turns | スレッド内の質問履歴 (質問文のみ) | 不可 | 全権 |

機密度: `1=社内公開 / 2=社外秘 / 3=極秘`。所属付与の既定上限は 2。極秘は管理者が明示的に上限 3 を付与した利用者のみ。

## 3. 部署別 RLS 設計

- 判定関数 `app.can_read(department, confidentiality)` (security definer, `search_path=''`)
  - `auth.uid()` の所属に、同じ部署かつ `max_confidentiality >= 文書の機密度` があるか
  - 入力として利用者ID・部署を受け取らない → 呼び出し側から偽装できない
- `documents`: `status='active' and app.can_read(department, confidentiality)`
- `document_chunks`: `exists (select 1 from documents d where d.id = document_id)` (documents の RLS が連鎖)
- `user_departments`: 自分の行の参照のみ。insert/update/delete ポリシーなし → 自己昇格不可
- `match_document_chunks()` は **security invoker**。呼び出し利用者の RLS がそのまま効き、未認証・`match_count>20` は拒否
- 6部署は同一ポリシーで扱い、部署追加は departments への行追加のみ (ポリシー変更不要)
- 役職階層別権限 (Phase 2) は user_departments に役職列を足し `can_read` を拡張する想定

## 4. 偽装防止と権限コンテキスト

1. Slack リクエストは署名 (HMAC-SHA256, 5分以内) を検証。`SLACK_ALLOWED_TEAM_ID` 以外のワークスペースは拒否
2. イベントから取るのは team_id / user_id のみ。**本文やプロフィールの「部署」は一切使わない**
3. `slack_user_links` を service_role で引いて社内ユーザーIDを得る。未連携・失効済みは拒否し監査ログに `rejected`
4. サーバーが `sub=社内ユーザーID, role=authenticated` の短命JWT (60秒) を発行
5. DB は検証済みJWTの `sub` だけを `auth.uid()` として使う。JWT に部署クレームを足しても無効
6. 検索結果は RLS 済み。さらにアプリ側で利用者自身の所属と再照合 (`filterByAccess`) してから Claude に渡す (多層防御)

### Web 画面の認証

- 利用者はサーバー側の認証結果だけで決まる。`/api/ask` は本文の `question` 以外を読まない (部署・利用者 ID を送っても無視。テスト済み)
- ローカル開発 (`NODE_ENV≠production` かつ `LOCAL_MOCK_MODE=1`) のみ、固定テスト利用者 7 名 (6部署 + 横断確認用 1 名) から選択できる
  - 受け付けるのは固定一覧の key のみ。部署名を送っても 400
  - サーバーがプロセス内の乱数鍵で HMAC 署名した Cookie (`HttpOnly; SameSite=Strict`, 8 時間) を発行。改ざん・期限切れは 401
  - Cookie に部署は入れない。権限は毎回 DB の `user_departments` から RLS で決まる
- 本番ビルド・`LOCAL_MOCK_MODE` 未設定では切り替え API は 404、`/api/ask` は常に 401 (SSO 実装までは誰も検索できない)
- 別オリジンからの POST は 403 (Origin 検査)

**Slack ⇔ 社内ユーザー連携の作り方 (次工程)**: Slack の DM でワンタイムURLを送付 → 社内 SSO (Entra ID 想定) でログイン → サーバーが `(team_id, slack_user_id, user_id)` を service_role で登録。利用者が任意の Slack ID を自分に紐付けたり、他人のIDを名乗ったりする経路は作らない。退職・異動時は `revoked_at` 設定と所属削除で即時無効化。

**重要な制約**: 接続ロール (本番の authenticator / ローカルの postgres) は `SET ROLE` で service_role に切り替えられる。このため、利用者入力を SQL として実行する経路を作らず、固定のパラメータ化 SQL と RPC のみを使う。本番の pg 接続は superuser ではなく authenticator 相当の権限の弱いユーザーを使う。

**service_role の用途限定**: 取り込みバッチ、Slack 連携解決、監査ログ書き込みのみ。利用者向け検索・回答コンテキスト取得では使わない (`searchAsUser` は `asUser` 経由でしか DB に触れない)。

## 5. 取り込み

- 抽出: PDF は `unpdf` でページ単位 (ページ番号保持)、Word は `mammoth` で見出しスタイル (h1〜h6) を節として利用 (ページ概念がないため page は null)
- 正規化: NFKC (PDF の康熙部首「⾏」→「行」等)
- PDF 見出し推定: 「1. 概要」「2.1 …」「第2章」「■ …」の短い行。「3.5億円…」「12ヶ月…」は本文扱い
- チャンキング: 見出し単位 → 600字超は改行・句点優先で分割 (overlap 80字)。見出し前の本文は「(冒頭)」節、見出しのない文書は文書名を節名にして本文を失わない
- 埋め込みテキストは「文書名 + 節名 + 本文」、保存する content は本文のみ
- メタデータ: 取り込み元の列 (SharePoint) > 文書ヘッダ行。部署・機密度が不明なら **rejected (fail closed)**、既存版も検索対象から外す
- 差分: 内容 SHA-256 で unchanged / updated、取り込み元から消えたものは論理削除 (チャンクは物理削除)
- 対象外: pptx (Phase 2)、OCR、.doc

SharePoint 差分同期は 9 章を参照。

## 6. 出典付き回答とハルシネーション対策

1. 検索結果 (RLS + 所属再照合済み) が 0 件 → Claude を呼ばず「該当情報が見つかりませんでした。」
2. 生成は構造化出力 `{status, claims[{text, citations[], evidence}]}`。evidence は参考文書からの逐語引用
3. サーバー側で各主張を検証し、通らないものは捨てる (`verify-answer.ts`)
   - citations が渡した文書番号 (1..N) の範囲外 = 架空の出典 → 不採用
   - evidence が引用元として挙げた文書本文に存在しない → 不採用
   - 主張の数値が引用元本文にない (数値の捏造) → 不採用
   - 参考文書にないファイル名を含む → 不採用
4. 採用された主張が 0 件 → 「該当情報なし」。出典は検証済み番号から DB の値 (ファイル名・ページ・節名) で組み立て、モデルの文章は使わない
5. 生成器の切り替え: `LLM_PROVIDER=mock` (既定) / `claude` (要 `ANTHROPIC_API_KEY`)。ローカルモックモードでは claude を設定エラーにして誤課金を防ぐ
   - Claude 実装は公式 SDK の `beta.messages.parse` + `betaZodOutputFormat`。拒否時は server-side fallback (`fallbacks: "default"`) を対応モデルのみ有効化 (Haiku 5.5 には無いので送らず、拒否はエラー扱い)
   - **モデルの既定値は持たない**。`LLM_PROVIDER=claude` には `CLAUDE_MODEL` の明示が必須 (高価格モデルの暗黙利用を防ぐ)。出力上限は `CLAUDE_MAX_TOKENS` (既定 4000)

### Q10・Q11 (該当なし) の判定

- 「関連性」(類似度) と「根拠」(回答に必要な記述の有無) を分ける。簡易埋め込みでは無関係な文書にも類似度が付くため、閾値だけでは判定しない
- 本番: Claude が根拠の有無を判断し (`status: no_answer`)、サーバーが引用を照合する (上記 3)
- ローカル (`EvidenceMockGenerator`): 質問の焦点語 (形態素分割した漢字・カタカナ・英数字の内容語。「何」「提案書」「内容」などの汎用語は除外) が、取得した文書に過半数書かれていなければ回答しない。書かれている場合は焦点語を含む文を逐語引用して回答する
  - 例 (公開用の自作サンプルの Q10・Q11): 「航空会社向けに作った提案資料は存在する？」「地震への備えについて提案した内容は？」は、
    焦点語 (航空・地震 など) が取得文書に書かれていないため該当情報なし
  - 評価質問の文面はハードコードしていない (評価外の例: 「量子コンピュータの導入事例は？」もテストで該当なしになる)
- 限界: 字面の照合のため、言い換え (例: 費用 ⇔ コスト) は扱えない
- 実 Claude (Haiku 5.5) では、Q10・Q11 とも関連文書 5 件を渡しても `no_answer` を返した (11 章)

## 7. Slack ボット (非同期処理)

```
Slack ─POST─▶ /api/slack/events
  1. 生ボディで署名検証 (HMAC-SHA256, ±5分)。不正・期限切れは 401
  2. イベント検証 (team 許可リスト・ID 形式・bot/subtype 除外)
  3. slack_event_queue へ INSERT (event_id 一意 → 再送は duplicate)。失敗したら 500 (成功応答を返さない)
  4. 200 ACK (計測 21ms。3秒以内)
  5. after() でワーカー起動 (ベストエフォート)
/api/slack/worker (Cron, Bearer CRON_SECRET) … 取りこぼし・再試行待ちを回収
ワーカー: claim (for update skip locked / ロック期限切れの再取得)
  → 「考え中」投稿 (ts を保存: 再試行で再投稿しない)
  → answerQuestion (回答本文を保存: 送信失敗の再試行で LLM を再実行しない)
  → chat.update で最終回答に差し替え (不能なら新規投稿)
  → 完了時に質問・回答本文をキューから消去
```

- Slack API の 429 は Retry-After を尊重、5xx・通信エラーは指数バックオフで最大3回。ジョブ単位でも最大5回 (5秒〜10分の間隔) 再試行し、最終失敗は利用者にエラーを通知
- スレッドの追加質問: `conversation_turns` に **同じスレッド かつ 同じ社内ユーザー** の質問文だけを保存・参照 (回答本文・文書内容は保存しない)。焦点語が少ない追加質問だけ直前の質問を検索語に補い、検索は毎回その時点の権限で再実行するため、権限変更後に古い内容が流用されることはない
- 同じスレッドに別の人が書き込んでも、その人の履歴は空で、その人の権限で検索される

## 8. 監査ログとガバナンス

| 観点 | 列 |
|---|---|
| 誰が | user_id, slack_team_id, slack_user_id |
| いつ | created_at, latency_ms |
| どの権限で | access_snapshot (検索時点の所属と機密度上限) |
| どのチャネルから | channel_type (mention/dm/thread), slack_channel_id, thread_ts, slack_event_id |
| 何を参照したか | retrieved_document_ids, retrieved_chunk_ids, cited_chunk_ids (検証を通過して回答に使われたもの) |
| 成否 | result_status (answered/no_result/no_answer/rejected/error), error_code, model |

- 回答本文・文書本文はログに保存しない (ID のみ)。質問文は監査に必要なため保存
- 追記専用 (更新・削除はトリガーで拒否)。利用者 (authenticated)・anon は参照不可。閲覧は管理者がサーバー側 (service_role) で行う
- 保持期間 (案): 監査ログ 1 年、キューの完了済み行 30 日、会話履歴 90 日。期限切れ削除は未実装
- 追記専用トリガーは service_role の削除も拒否する。このため現状は期限切れ削除ができず、監査ログのある利用者は `auth.users` から削除できない (`user_id` の `on delete set null` が更新として拒否される。ローカルで確認)。対応案は [governance.md](governance.md) 6 章
- 機密度・部署の変更は即時に検索へ反映 (検索結果のキャッシュを持たない)。テストで、極秘化した文書が同じスレッドの再質問でも使われないことを確認

## 9. SharePoint 差分同期と月次運用

| 要件 | 実装 |
|---|---|
| 新規検出 | Graph delta の item → `SourceChange` (`driveItemToChange`)。pdf/docx 以外・フォルダは無視 |
| 更新の再取り込み | 内容 SHA-256 が変われば再抽出・再チャンク・再埋め込み |
| 権限変更の反映 | 内容同一で列 (部署・機密度・作成年・客先) が変われば `metadata_updated` (再埋め込みなし)。不正値なら検索から外す |
| 削除 | deleted item → 論理削除 + チャンク削除 |
| 失敗時の再試行 | ダウンロードは最大3回。残った失敗は failed を記録し、delta token を進めない (次回同じ差分を再取得) |
| 途中停止後の再開 | heartbeat が60分途絶えた running は aborted。token は未更新のため次回同じ差分を再処理し、処理済みはハッシュ一致で unchanged |
| 二重取り込み防止 | 同一ソースの running は部分一意インデックスで1件のみ。一覧内の重複 item は skipped_duplicate。文書は (source_system, source_id) で一意 |

### 月次 Cron の設定案 (未設定)

- 実行: 毎月2日 03:00 JST (`0 18 1 * *` UTC)。月末更新分を取り込むため月初2日目とする
- 実行環境の候補: GitHub Actions の schedule (本リポジトリは公開予定のため、資格情報を扱う同期は非公開リポジトリまたは社内環境で実行) または社内 PC のタスクスケジューラ。埋め込みを無料のローカルモデルで行う場合もバッチ側で完結する
- Slack ワーカーの回収用 Cron (`/api/slack/worker`) は 5〜15 分間隔を想定。プランによって最短間隔が異なるため、ホスティング決定時に確認する

### 運用手順

1. 実行前: 前回の run が `running` のまま残っていないか確認 (60分超は自動で aborted)
2. 実行: `ingestion_runs` に1件作成され、終了時に succeeded / partial / failed
3. 実行後: `ingestion_log` の rejected (部署・機密度の未設定・不正) と failed を確認し、SharePoint の列を修正して再実行 (再実行しても二重取り込みにならない)
4. 月次報告: 追加・更新・権限変更・削除・拒否・失敗の件数 (`ingestion_runs.stats`) と、監査ログの件数・該当なし率を記録
5. 四半期ごと: 部署所属と極秘付与の棚卸し (退職・異動者の所属削除、Slack 連携の失効)

## 10. 評価 (Recall@5)

- 単位: 上位5チャンク (= Claude に渡す参考文書) に正解文書が含まれる割合。複数正解 (Q9) は 見つかった数/正解数
- 実行: `npm run eval:local` (検索の Recall@5 と、回答フロー: 出典に正解文書を含むか・該当なし質問で回答を控えたか・Q12 で IT 文書が検索/出典/本文に出ないか)
- 評価データ: 既定は教材 (`data/samples/`、Git 管理外)。`--samples <フォルダ>` で公開用の自作サンプル (`npm run demo:samples` で生成) も評価できる。
  フォルダには文書と質問 CSV (列: 番号,質問,正解文書,正解の根拠,種別) を 1 つ置く。正解文書はファイル名先頭の `<接頭辞>-doc<番号>` で照合
- 自動テスト・ローカル E2E は自作サンプル (`fixtures/demo-corpus.ts`、PDF は実行時に生成) を使う。教材を使うテスト (3 件) は教材がある環境だけで動き、教材の内容はコードに書かない
- ローカル埋め込みは文字 bigram ハッシュ (無料・決定的) のため、**本番埋め込みモデルで再測定が必要**

## 11. 費用方針 (概算の考え方)

- 月額: Supabase Pro + ホスティング + Claude API 従量 + 埋め込み。5,000 文書 × 約10 チャンク ≒ 5万ベクトル (384次元)
- 埋め込みは 384 次元の多言語モデル (例: multilingual-e5-small) をバッチ側で実行すれば API 費用ゼロ
- Claude は回答ごとに参考文書5件 (≒3,000〜4,000 トークン) + 回答。検索0件・未連携・不正入力では呼ばない。送信失敗の再試行でも再生成しない
- 具体額は採用モデル決定時に最新の料金表で見積もる

### 実 API 評価 (2026-12-12 実施・再実行しない)

`npm run eval:claude -- --model claude-haiku-5-5 --questions 1,5,10,11,12` は既定で **見積もりのみ** (API を呼ばない)。
実行には `--execute --i-understand-this-is-paid` と `ANTHROPIC_API_KEY` の両方が必要。

- モデルは `src/lib/eval/claude-eval.ts` の単価表にあるもの (現在 `claude-haiku-5-5`: 入力 $0.10 / 出力 $0.50 per MTok、2026-12-12 公式料金表で確認) のみ
- 予算は USD (`--budget-usd`、既定かつ上限 0.10)。各呼び出しの前に「計上済み + 最大想定費用」が予算内か確認し、超える可能性があれば停止。
  最大想定費用 = 入力上限 (UTF-8 バイト数 + 3,000) + 出力 `max_tokens` 全量。使用量不明の呼び出しは最大想定費用で計上
- 1 問 1 回まで。SDK 自動再試行なし (`maxRetries: 0`)。応答のない API エラーが出たら残りは呼ばずに停止
- 出力上限は既定 4000 (思考トークンを含む。Haiku 5.5 は adaptive 思考が既定で effort は low)
- 検索 0 件と RLS 検証 (Q12) は API を呼ばない。Q12 は人事部利用者の検索結果・送信予定の入力・回答・出典に人事以外の文書が無いことを検証し、
  対照として全部署の利用者では IT 文書が検索されることも確認する。どの質問でも権限外の文書が入力に含まれれば送信せず失敗
- 記録は `.local/reports/claude-eval-{estimate|execute}-<日時>.json` に逐次保存 (呼び出し前後・中断時も)。API キーは保存しない。
  同じモデル・同じ質問の実行記録 (途中終了を含む) があれば再実行を拒否する
- 5 問の最大想定費用は約 $0.0104 (API 4 回)

**結果** (`claude-haiku-5-5`、教材の Q1・Q5・Q10・Q11・Q12、1 回のみ実施。記録は Git 管理外の `.local/reports/`。自作サンプルでの実 API 評価はしていない)

| 質問 | API | 結果 | 入力 / 出力トークン |
|---|---|---|---|
| Q1 (出典付き回答) | 1 回 | answered。正解文書 (doc1) を出典に回答 | 1,455 / 109 |
| Q5 (IT・数値の質問) | 1 回 | answered。正解の数値と正解文書 (doc3) を出典に回答 | 1,565 / 99 |
| Q10 (該当なし) | 1 回 | no_answer | 1,593 / 18 |
| Q11 (該当なし) | 1 回 | no_answer | 1,623 / 18 |
| Q12 (人事→IT) | なし | 権限外文書は検索結果・入力・回答・出典のいずれにも無し。対照 (全部署) では doc3 が検索される | - |

- 合計: API 4 回、入力 6,236 / 出力 244 トークン、実費 $0.000746、エラー 0、検証で不採用の主張 0 件
- 入力の実測は見積もり上限 (約 5,800〜6,200) の 3 割弱。上限見積もりは安全側に働いた
- 限界: 検索はローカルの簡易埋め込み、質問は 4 問のみ。本番埋め込み・より多くの質問での再評価が必要

## 12. テスト結果 (ローカル・モック)

| 区分 | 件数 | 主な内容 |
|---|---|---|
| 単体・API ルート (vitest) | 150 (+ 教材がある環境で 3) | 抽出・チャンク・RLS・回答検証・Slack フロー・監査・同期・Web API・実API評価の費用/権限判定。自作サンプルで実行 |
| ローカル E2E (HTTP, ポート 3700) | 36 | 自作サンプルで実行。Slack 13 項目、Web 21 項目 (Q1〜Q12・部署別・未認証)、本番ビルド 2 項目 |
| Recall@5 (Q1〜Q9) | 9/9 | 自作サンプル・教材とも。簡易埋め込みのため本番モデルで再測定が必要 |

## 13. 実装状況の区別

| 区分 | 対象 |
|---|---|
| 実 API で確認 | Claude による回答生成 (Haiku 5.5・評価スクリプトから 4 回のみ) |
| モックで検証済み | 回答生成 (根拠判定モック)、Slack 送信 (ファイル記録)、DB (PGlite)、SharePoint (偽 transport)、埋め込み (bigram ハッシュ)、Web 認証 (開発用固定利用者) |
| 実装済み・未接続 | Web・Slack からの Claude 呼び出し (`LLM_PROVIDER=claude`)、Slack 実送信 (`WebSlackClient`) |
| 未実装 | 本番 DB 接続 (pg)、SSO 認証・Slack 連携フロー、SharePoint Graph transport、本番埋め込み、保持期間削除、Cron 設定、管理画面 |

本番運用には、実 Supabase での RLS 再検証、本番埋め込みでの Recall 再測定、より多くの質問での実 Claude 評価、認証 (SSO) の実装とセキュリティレビューが追加で必要。本番 SLA は未定義。

## 14. 次工程

1. Web / Slack 共通の本番認証 (社内 SSO) と Slack ⇔ 社内ユーザー連携
2. 本番埋め込みモデルの決定と Recall@5 の再測定
3. Supabase 実環境 (承認後) へのマイグレーション適用 (0001〜0003) と `Database` の pg 実装 (`getRuntime` の本番分岐)
4. Slack App 作成・署名シークレット/ボットトークン設定・`WebSlackClient` の有効化
5. SharePoint の Graph transport 実装と月次 Cron の設定
6. 保持期間に基づく削除の設計 (追記専用トリガーとの両立) と承認手順
7. 本番埋め込み・多めの質問での実 Claude 再評価

Phase 2 の提案は [comparison-phase2.md](comparison-phase2.md)。
