-- =====================================================================
-- 0002: Slack 非同期処理キュー / スレッド会話履歴 / 監査ログ拡張 / 同期の再開・二重実行防止
-- 追加テーブルはすべて service_role 専用 (利用者 = authenticated からは参照・更新不可)
-- =====================================================================

-- ---------------------------------------------------------------------
-- Slack イベントキュー: ACK 前に永続化し、ワーカーが非同期に処理する
-- event_id の一意制約で Slack の再送・重複配信を排除する
-- ---------------------------------------------------------------------
create table public.slack_event_queue (
  id              bigint generated always as identity primary key,
  event_id        text        not null unique check (length(event_id) between 1 and 64),
  slack_team_id   text        not null,
  slack_user_id   text        not null,
  channel_id      text        not null,
  channel_type    text        not null check (channel_type in ('mention', 'dm', 'thread')),
  reply_thread_ts text,                                   -- 返信先スレッド (DM 直下は null)
  question        text        not null check (length(question) <= 4000),
  status          text        not null default 'pending' check (status in ('pending', 'processing', 'done', 'failed')),
  attempts        integer     not null default 0,
  next_attempt_at timestamptz not null default now(),
  locked_until    timestamptz,
  thinking_ts     text,                                   -- 送信済み「考え中」メッセージ (再試行時に重複投稿しない)
  answer_text     text,                                   -- 生成済み回答 (送信失敗時に再生成しない。完了時に消去)
  last_error      text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create index slack_event_queue_ready_idx on public.slack_event_queue (next_attempt_at) where status in ('pending', 'processing');

-- ---------------------------------------------------------------------
-- スレッド内の会話履歴 (必要最小限: 質問文のみ。回答本文や文書内容は保存しない)
-- 参照は「同じスレッド かつ 同じ社内ユーザー」に限定する (アプリ側 + 本表は service_role 専用)
-- ---------------------------------------------------------------------
create table public.conversation_turns (
  id            bigint generated always as identity primary key,
  slack_team_id text        not null,
  channel_id    text        not null,
  thread_ts     text        not null,
  user_id       uuid        not null references auth.users (id) on delete cascade,
  question      text        not null check (length(question) <= 2000),
  result_status text        not null,
  created_at    timestamptz not null default now()
);

create index conversation_turns_thread_idx
  on public.conversation_turns (slack_team_id, channel_id, thread_ts, user_id, created_at desc);

-- ---------------------------------------------------------------------
-- 監査ログの拡張
--   access_snapshot: 検索時点の所属と機密度上限 (どの権限で検索したか)
--   cited_chunk_ids: 検証を通過して回答に使われたチャンク
--   no_answer: 関連文書はあったが回答の根拠がなかった
-- ---------------------------------------------------------------------
alter table public.query_logs
  add column access_snapshot jsonb    not null default '[]'::jsonb,
  add column cited_chunk_ids bigint[] not null default '{}',
  add column slack_event_id  text;

alter table public.query_logs drop constraint query_logs_result_status_check;
alter table public.query_logs add constraint query_logs_result_status_check
  check (result_status in ('answered', 'no_result', 'no_answer', 'rejected', 'error'));

-- ---------------------------------------------------------------------
-- 同期: 二重実行防止 (同一ソースで running は1件のみ)・停止検知 (heartbeat)・メタデータのみの変更
-- ---------------------------------------------------------------------
alter table public.ingestion_runs add column heartbeat_at timestamptz not null default now();
alter table public.ingestion_runs drop constraint ingestion_runs_status_check;
alter table public.ingestion_runs add constraint ingestion_runs_status_check
  check (status in ('running', 'succeeded', 'partial', 'failed', 'aborted'));
create unique index ingestion_runs_one_running_idx on public.ingestion_runs (source) where status = 'running';

alter table public.ingestion_log drop constraint ingestion_log_action_check;
alter table public.ingestion_log add constraint ingestion_log_action_check
  check (action in ('created', 'updated', 'metadata_updated', 'unchanged', 'deleted', 'rejected', 'failed', 'skipped_duplicate'));

-- ---------------------------------------------------------------------
-- 権限 (利用者からは不可視)
-- ---------------------------------------------------------------------
alter table public.slack_event_queue  enable row level security;
alter table public.conversation_turns enable row level security;
revoke all on public.slack_event_queue, public.conversation_turns from anon, authenticated;
grant all on public.slack_event_queue, public.conversation_turns to service_role;
