-- Web 画面からの質問を監査ログで区別する (channel_type = 'web')
alter table public.query_logs drop constraint query_logs_channel_type_check;
alter table public.query_logs add constraint query_logs_channel_type_check
  check (channel_type in ('mention', 'dm', 'thread', 'local', 'web'));
