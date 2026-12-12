# ガバナンス手順書 (案件7)

> 学習用の模擬案件です。手順の関数・SQL はローカル (PGlite) のテストで検証したもので、**本番 Supabase では未検証**です。
> 本番適用前に、実環境で同じ確認 (RLS・権限変更の即時反映) を行ってください。

表記: ✅ 実装済み・ローカルで検証済み / 🟡 実装済み・実環境に未接続 / ⬜ 未実装 (本番前に必要)

## 1. 原則

- 権限の唯一の根拠は `user_departments` (利用者 × 部署 × 機密度上限)。Slack の表示名・本文・JWT の追加情報は使わない
- 機密度: `1=社内公開 / 2=社外秘 / 3=極秘`。所属付与の既定上限は 2、極秘 (3) は明示付与のみ
- 権限・文書属性の変更は **即時に** 検索・回答へ反映される (検索結果のキャッシュを持たない) ✅ テスト済み
- 管理操作は service_role (RLS を回避する強い権限) で行う。利用者向けの検索経路からは管理処理を import できない ✅ テストで点検
- 管理操作の入口は `src/lib/admin/access.ts` の関数のみ。**管理画面・CLI・操作履歴の記録は ⬜ 未実装**。本番では誰がいつ変更したかを別途記録する (変更申請票など)

## 2. 文書の機密度・部署の変更

| 方法 | 状況 |
|---|---|
| SharePoint の列 (部署・機密度) を変更 → 次回の差分同期で反映 (再埋め込みなし) | 🟡 偽 transport で検証済み |
| 緊急時: 管理者が直接変更 `setDocumentClassification(db, documentId, { confidentiality: 3 })` | ✅ テスト済み |

```sql
-- 緊急時の直接変更 (service_role)。SharePoint 側も必ず同じ値に直す (直さないと次回同期で戻る)
update public.documents set confidentiality = 3, updated_at = now() where id = '<document_id>';
```

- 列が不正な値になった文書は検索対象から外れる (fail closed) ✅
- 極秘化した文書は、同じスレッドでの再質問でも検索・回答に使われない ✅

## 3. 文書の削除

| 方法 | 状況 |
|---|---|
| SharePoint で削除 → 差分同期で論理削除 (`status='deleted'`) + チャンク (本文・埋め込み) を物理削除 | 🟡 偽 transport で検証済み |
| 緊急時: 管理者が直接削除 (下記 SQL。`markDocumentDeleted` と同じ処理) | ✅ 関数はテスト済み |

```sql
-- service_role で実行。文書行は監査ログの参照先として残し、本文・埋め込みだけを消す
delete from public.document_chunks where document_id = '<document_id>';
update public.documents set status = 'deleted', updated_at = now() where id = '<document_id>';
```

- 削除済み文書は同じ部署の利用者にも見えない ✅
- 監査ログには文書 ID だけが残り、本文は残らない

## 4. 部署異動・入退社・アクセス権限の変更

| 事象 | 手順 (service_role) | 状況 |
|---|---|---|
| 入社・所属追加 | `grantDepartment(db, userId, "it", 2, "<承認者>")` | ✅ |
| 極秘の付与 | 同上で上限を 3。承認記録を残す | ✅ |
| 異動 | 新部署を付与 → 旧部署を `revokeDepartment(db, userId, "<旧部署>")`。兼務期間がある場合は解除日を決めて実施 | ✅ 解除の即時反映をテスト済み |
| 退職 | 全所属を解除 + `revokeSlackLink(db, teamId, slackUserId)` | ✅ |
| Slack アカウントの紐付け | `linkSlackUser(...)`。利用者が自分で任意の ID を紐付ける経路は作らない | ✅ 関数 / ⬜ SSO 経由の連携フロー |

```sql
-- 現在の所属と極秘付与の一覧 (棚卸し)
select user_id, department, max_confidentiality, granted_by, granted_at
from public.user_departments order by user_id, department;

-- 退職者の無効化
delete from public.user_departments where user_id = '<user_id>';
update public.slack_user_links set revoked_at = now() where user_id = '<user_id>' and revoked_at is null;
```

**注意 (ローカルで確認済みの制約)**: 監査ログがある利用者は、`auth.users` から削除できません。
監査ログの `user_id` は「利用者削除時に NULL にする」設定ですが、監査ログの追記専用トリガーがこの更新も拒否するためです。
退職者は **所属解除と Slack 連携の失効で無効化** し、アカウント削除は 6 章の保存期間ルールを決めてから行ってください。

## 5. 監査ログの確認

記録項目: 誰が (user_id / Slack ID)・いつ・どの権限で (検索時点の所属スナップショット)・どのチャネルから・どの文書/チャンクを参照し・どれを出典にし・成功したか。
回答本文と文書本文は保存しない。利用者 (authenticated)・anon は閲覧不可 ✅

```sql
-- 特定利用者の直近の利用 (service_role)
select created_at, channel_type, result_status, error_code, question,
       retrieved_document_ids, cited_chunk_ids, access_snapshot
from public.query_logs where user_id = '<user_id>' order by created_at desc limit 50;

-- 特定文書がいつ・誰の回答の出典になったか
select l.created_at, l.user_id, l.channel_type
from public.query_logs l
where exists (select 1 from public.document_chunks c
              where c.document_id = '<document_id>' and c.id = any (l.cited_chunk_ids))
order by l.created_at desc;

-- 拒否・エラーの確認
select created_at, user_id, slack_user_id, result_status, error_code
from public.query_logs where result_status in ('rejected', 'error') order by created_at desc limit 100;
```

- 削除済み文書はチャンクが消えるため、2 番目の SQL では追えない。文書単位の追跡は `retrieved_document_ids` (文書 ID) を使う
- 閲覧画面は ⬜ 未実装。閲覧できる管理者を限定し、閲覧自体の記録方法を本番前に決める

## 6. 保存期間と削除

> **制約 (現状)**: 監査ログ (`query_logs`) は、どの権限 (service_role を含む) でも更新・削除できません。
> そのため、保存期間を過ぎた監査ログも残り続け、監査ログを持つ利用者は `auth.users` から削除できません (4 章)。
>
> **本番前の必須対応 (⬜ 未対応)**: 次がすべて済むまで、本番運用を開始しないでください。
> 1. 監査ログの保存期間を、社内規程・法令に合わせて決める
> 2. 期限切れログの削除方法 (下記 1〜3 のいずれか) を設計・承認・実装し、本番環境で検証する
> 3. 退職者のアカウント削除や本人からの削除依頼があった場合の扱い (匿名化など) を決める
> 4. 監査ログに保存される質問文の扱い (閲覧者の限定・マスキング) を決める

| 項目 | 実装済み | 本番運用で必要なこと |
|---|---|---|
| 監査ログ (`query_logs`) | ✅ 追記専用 (更新・削除をトリガーで拒否。service_role でも不可) | 保存期間の決定 (案: 1 年。社内規程・法令に合わせる)。期限切れ削除の手順 ⬜ |
| Slack キュー (`slack_event_queue`) | ✅ 完了時に質問・回答本文を消去 | 完了済み行の削除 (案: 30 日) ⬜ |
| 会話履歴 (`conversation_turns`) | ✅ 同一スレッド・同一利用者の質問文のみ保存 | 削除 (案: 90 日) ⬜ |
| 取り込みログ (`ingestion_runs` / `ingestion_log`) | ✅ 記録 | 保存期間の決定 ⬜ |

**監査ログの削除について**: 追記専用トリガーにより、現状は管理者でも削除できません (ローカルで確認済み)。
期限切れ削除を行うには、本番前に次のいずれかを設計・承認する必要があります。

1. 期限切れ行だけを削除できる専用の削除関数 (実行者を限定し、削除件数と実行者を別の記録に残す)
2. 月次の保守作業として、承認のうえトリガーを一時的に無効化して削除し、直後に有効化する (手順書と二人体制)
3. 外部の長期保管 (アーカイブ) へ移してから削除する

いずれも ⬜ 未実装です。削除の前に、調査・訴訟対応などで保全が必要なログがないか確認してください。

## 7. 棚卸し (四半期)

1. `user_departments` の一覧を人事情報と突き合わせ、退職・異動者の所属を解除
2. 極秘 (上限 3) の付与者を確認し、不要な付与を下げる
3. `slack_user_links` の有効な連携を確認し、退職者を失効
4. 結果 (実施日・確認者・変更件数) を記録
