# SharePoint 差分同期と再実行 (案件7)

> 学習用の模擬案件です。同期の処理は **偽の SharePoint (偽 transport) を使ったローカルテストで検証** したもので、
> Microsoft Graph への実接続・実行コマンド・Cron は ⬜ 未実装です。

## 1. 仕組み

```
SharePoint ライブラリ ──(Graph delta: 前回からの変更だけ)──▶ SharePointDeltaConnector
   │ 列: 部署・機密度・作成年・客先                          │ pdf/docx 以外・フォルダは無視
   ▼                                                         ▼
runIngestion (service_role)
   ├─ 新規        → 抽出 → 節チャンク → 埋め込み → 保存            (created)
   ├─ 内容が変化  → 再抽出・再チャンク・再埋め込み               (updated)
   ├─ 列だけ変化  → 部署・機密度を更新 (再埋め込みなし)          (metadata_updated)
   ├─ 内容同一    → 何もしない                                   (unchanged)
   ├─ 削除        → 論理削除 + チャンク削除                       (deleted)
   ├─ 列が不正    → 取り込まない・既存版も検索から外す            (rejected)
   └─ 失敗        → 記録し、delta token を進めない                (failed)
```

| 要件 | 実装 | 検証 |
|---|---|---|
| 新規・更新・権限変更・削除の反映 | `src/lib/ingest/sharepoint.ts`, `run.ts` | ✅ `tests/sync.test.ts` |
| ダウンロード失敗の再試行 | 1 ファイル最大 3 回 | ✅ |
| 失敗が残った場合 | run は partial / failed。delta token を進めない → 次回同じ差分を再取得 | ✅ |
| 途中停止 | heartbeat が 60 分途絶えた running は aborted。次回は token を進めずに再処理 | ✅ |
| 二重取り込み防止 | 同一ソースの running は 1 件のみ (一意インデックス)・内容ハッシュ一致は unchanged・一覧内の重複は 1 回 | ✅ |
| Graph 接続 (認証・HTTP) | `SharePointTransport` を実装して注入する設計 | ⬜ 未実装 |
| 実行コマンド・Cron | 案: 毎月 2 日 03:00 JST | ⬜ 未実装 |

## 2. 月次の実行手順 (本番想定)

1. **実行前**: 前回の run が残っていないか確認
   ```sql
   select id, status, started_at, finished_at, stats from public.ingestion_runs
   where source = 'sharepoint' order by started_at desc limit 5;
   ```
   `running` のまま 60 分を超えたものは、次回開始時に自動で `aborted` になる
2. **実行**: 取り込みバッチを起動 (⬜ コマンド未作成。`runIngestion(db, new SharePointDeltaConnector(transport), embedder)` を呼ぶ)
3. **結果確認**: status が `succeeded` なら完了。`partial` / `failed` は下記 3 章
4. **拒否の確認**: 部署・機密度の列が未設定・不正な文書
   ```sql
   select l.file_name, l.action, l.detail from public.ingestion_log l
   where l.run_id = '<run_id>' and l.action in ('rejected', 'failed') order by l.action, l.file_name;
   ```
5. **報告**: `ingestion_runs.stats` の件数を月次報告に転記

## 3. 失敗時の再実行

| 状態 | 意味 | 対処 |
|---|---|---|
| `failed` / `partial` | 一部または全部のファイルが失敗。delta token は前回のまま | 原因 (ネットワーク・権限・ファイル破損) を直し、**そのまま再実行**。成功済みのファイルは内容ハッシュ一致で unchanged になり、二重に取り込まれない |
| `aborted` | 処理中に停止 (heartbeat 途絶) | 再実行するだけ。token は進んでいないので変更を取りこぼさない |
| `rejected` (ファイル単位) | 部署・機密度の列の不備 | SharePoint の列を直して再実行 (列の変更が差分として届く) |
| 同時実行エラー | 別の同期が running | 先の run の終了 (または 60 分後の aborted) を待つ |

- 再実行は何度行っても安全 (冪等) になるよう設計している
- 失敗が続くファイルは、`ingestion_log.detail` のエラー内容を確認し、SharePoint 側でファイルを修正する

## 4. 本番接続前に必要な作業

1. Graph API のアプリ登録 (読み取り専用の最小権限)・資格情報の安全な保管
2. `SharePointTransport` の実装 (delta の取得・ファイルのダウンロード・429 の Retry-After 対応)
3. 本番埋め込みモデルの決定 (現在はローカル用の簡易埋め込み)
4. 実行環境と Cron の決定・設定、失敗時の通知先
5. 小規模なライブラリでの試験同期と、権限変更・削除が検索に反映されることの実環境確認
