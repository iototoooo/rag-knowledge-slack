-- =====================================================================
-- 案件7: RAGナレッジ検索 + Slack連携  初期スキーマ
--
-- 方針
--  * アクセス制御は DB 側 (RLS) で強制する。プロンプトやアプリ側チェックは多層防御の補助。
--  * 利用者向け検索は「authenticated ロール + 利用者IDを sub に持つ短命JWT」で実行する。
--    service_role は RLS を回避するため、取り込みバッチ・監査ログ書き込み・Slack連携解決にのみ使う。
--  * 部署は利用者入力 (Slack本文やJWTの任意クレーム) から決して取らない。
--    権限は user_departments (サーバー管理者のみ更新可) と auth.uid() からのみ導出する。
--  * 機密度: 1=社内公開 / 2=社外秘 / 3=極秘。
--    部署が一致しても、所属の max_confidentiality 未満の文書は見えない (極秘は明示付与のみ)。
--
-- 前提: Supabase (auth スキーマ, auth.uid(), anon/authenticated/service_role, extensions スキーマ)
-- ローカル検証では supabase/local/shim.sql が同等の最小環境を用意する。
-- =====================================================================

create extension if not exists vector with schema extensions;

create schema if not exists app;
grant usage on schema app to authenticated, service_role;

-- ---------------------------------------------------------------------
-- 部署マスタ (6部署)
-- ---------------------------------------------------------------------
create table public.departments (
  code    text primary key check (code ~ '^[a-z_]{2,32}$'),
  name_ja text not null unique
);

insert into public.departments (code, name_ja) values
  ('strategy',   '戦略'),
  ('operations', '業務'),
  ('it',         'IT'),
  ('hr',         '人事'),
  ('sales',      '営業'),
  ('admin',      '管理');

-- ---------------------------------------------------------------------
-- 利用者の部署所属 (権限の唯一の根拠)
-- ---------------------------------------------------------------------
create table public.user_departments (
  user_id             uuid        not null references auth.users (id) on delete cascade,
  department          text        not null references public.departments (code),
  max_confidentiality smallint    not null default 2 check (max_confidentiality between 1 and 3),
  granted_by          text        not null,
  granted_at          timestamptz not null default now(),
  primary key (user_id, department)
);

-- ---------------------------------------------------------------------
-- 文書
-- ---------------------------------------------------------------------
create table public.documents (
  id                 uuid        primary key default gen_random_uuid(),
  source_system      text        not null check (source_system in ('local', 'sharepoint')),
  source_id          text        not null,               -- SharePoint driveItem id / ローカル相対パス
  file_name          text        not null,
  file_type          text        not null check (file_type in ('pdf', 'docx', 'md')),
  title              text        not null,
  department         text        not null references public.departments (code),
  client_name        text,
  created_year       smallint    check (created_year between 1990 and 2100),
  confidentiality    smallint    not null check (confidentiality between 1 and 3),
  content_hash       text        not null check (content_hash ~ '^[0-9a-f]{64}$'),
  page_count         integer,
  status             text        not null default 'active' check (status in ('active', 'archived', 'deleted')),
  source_modified_at timestamptz,
  ingested_at        timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (source_system, source_id)
);

create index documents_department_idx on public.documents (department, confidentiality) where status = 'active';

-- ---------------------------------------------------------------------
-- チャンク (出典: ファイル名は documents、ページ・見出しはチャンクに保持)
-- ---------------------------------------------------------------------
create table public.document_chunks (
  id             bigint generated always as identity primary key,
  document_id    uuid     not null references public.documents (id) on delete cascade,
  chunk_index    integer  not null check (chunk_index >= 0),
  section_title  text,
  page_start     integer,                                  -- Word はページ情報なし (null)
  page_end       integer,
  content        text     not null check (length(content) > 0),
  char_count     integer  not null,
  embedding      extensions.vector(384) not null,
  unique (document_id, chunk_index)
);

create index document_chunks_document_idx on public.document_chunks (document_id);
create index document_chunks_embedding_idx on public.document_chunks
  using hnsw (embedding extensions.vector_cosine_ops);

-- ---------------------------------------------------------------------
-- Slack 利用者 ⇔ 社内ユーザー対応 (サーバーのみ参照・更新)
--   連携は SSO ログイン後の連携フローで service_role が作成する。
--   利用者自身は作成・参照できない → 他人の Slack ID を自分に紐付ける偽装を防ぐ。
-- ---------------------------------------------------------------------
create table public.slack_user_links (
  slack_team_id text        not null check (slack_team_id ~ '^T[A-Z0-9]{2,20}$'),
  slack_user_id text        not null check (slack_user_id ~ '^[UW][A-Z0-9]{2,20}$'),
  user_id       uuid        not null references auth.users (id) on delete cascade,
  linked_at     timestamptz not null default now(),
  revoked_at    timestamptz,
  primary key (slack_team_id, slack_user_id)
);

create unique index slack_user_links_active_user_idx
  on public.slack_user_links (slack_team_id, user_id) where revoked_at is null;

-- ---------------------------------------------------------------------
-- 取り込み (月次差分同期) の実行記録とファイル単位ログ
-- ---------------------------------------------------------------------
create table public.ingestion_runs (
  id          uuid        primary key default gen_random_uuid(),
  source      text        not null check (source in ('local', 'sharepoint')),
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  status      text        not null default 'running' check (status in ('running', 'succeeded', 'partial', 'failed')),
  delta_token text,                                         -- SharePoint (Graph delta) の次回トークン
  stats       jsonb       not null default '{}'::jsonb
);

create table public.ingestion_log (
  id          bigint generated always as identity primary key,
  run_id      uuid        not null references public.ingestion_runs (id) on delete cascade,
  source_id   text        not null,
  file_name   text        not null,
  document_id uuid        references public.documents (id) on delete set null,
  action      text        not null check (action in ('created', 'updated', 'unchanged', 'deleted', 'rejected', 'failed')),
  detail      text,
  chunk_count integer,
  created_at  timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- 監査ログ (追記専用)
-- ---------------------------------------------------------------------
create table public.query_logs (
  id                     bigint generated always as identity primary key,
  created_at             timestamptz not null default now(),
  user_id                uuid        references auth.users (id) on delete set null,
  slack_team_id          text,
  slack_user_id          text,
  slack_channel_id       text,
  channel_type           text        not null check (channel_type in ('mention', 'dm', 'thread', 'local')),
  thread_ts              text,
  question               text        not null check (length(question) <= 2000),
  result_status          text        not null check (result_status in ('answered', 'no_result', 'rejected', 'error')),
  retrieved_document_ids uuid[]      not null default '{}',
  retrieved_chunk_ids    bigint[]    not null default '{}',
  top_similarity         real,
  latency_ms             integer,
  model                  text,
  error_code             text
);

create index query_logs_created_idx on public.query_logs (created_at);
create index query_logs_user_idx on public.query_logs (user_id, created_at);

create function app.reject_modification() returns trigger
language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = '42501';
end $$;

create trigger query_logs_append_only
  before update or delete on public.query_logs
  for each row execute function app.reject_modification();

-- =====================================================================
-- 権限判定
-- =====================================================================

-- 呼び出し利用者が (部署, 機密度) の文書を読めるか。
-- security definer: user_departments を直接参照 (RLS の再帰を避ける)。auth.uid() 以外の入力で利用者を決めない。
create function app.can_read(p_department text, p_confidentiality smallint)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.user_departments ud
    where ud.user_id = auth.uid()
      and ud.department = p_department
      and ud.max_confidentiality >= p_confidentiality
  );
$$;

revoke all on function app.can_read(text, smallint) from public;
grant execute on function app.can_read(text, smallint) to authenticated;

-- =====================================================================
-- RLS
-- =====================================================================
alter table public.departments      enable row level security;
alter table public.user_departments enable row level security;
alter table public.documents        enable row level security;
alter table public.document_chunks  enable row level security;
alter table public.slack_user_links enable row level security;
alter table public.ingestion_runs   enable row level security;
alter table public.ingestion_log    enable row level security;
alter table public.query_logs       enable row level security;

-- 既定権限を一旦すべて剥がし、必要最小限だけ付与する
revoke all on public.departments, public.user_departments, public.documents, public.document_chunks,
              public.slack_user_links, public.ingestion_runs, public.ingestion_log, public.query_logs
  from anon, authenticated;

grant select on public.departments, public.user_departments, public.documents, public.document_chunks
  to authenticated;

grant all on public.departments, public.user_departments, public.documents, public.document_chunks,
             public.slack_user_links, public.ingestion_runs, public.ingestion_log, public.query_logs
  to service_role;

create policy departments_read on public.departments
  for select to authenticated using (true);

-- 自分の所属のみ参照可。insert/update/delete のポリシーは作らない = 自己昇格不可
create policy user_departments_read_own on public.user_departments
  for select to authenticated using (user_id = auth.uid());

-- 6部署共通: 有効な文書のうち、所属部署かつ許可された機密度以下のものだけ
create policy documents_read_by_department on public.documents
  for select to authenticated
  using (status = 'active' and app.can_read(department, confidentiality));

-- チャンクは親文書が見える場合のみ (サブクエリにも documents の RLS が適用される)
create policy document_chunks_read_by_document on public.document_chunks
  for select to authenticated
  using (exists (select 1 from public.documents d where d.id = document_chunks.document_id));

-- slack_user_links / ingestion_* / query_logs: authenticated 向けポリシーなし = 全拒否 (service_role のみ)

-- =====================================================================
-- ベクトル検索 (security invoker: 呼び出し利用者の RLS がそのまま効く)
-- =====================================================================
create function public.match_document_chunks(
  query_embedding extensions.vector(384),
  match_count     integer default 5,
  min_similarity  real    default 0
)
returns table (
  chunk_id        bigint,
  document_id     uuid,
  file_name       text,
  title           text,
  department      text,
  confidentiality smallint,
  section_title   text,
  page_start      integer,
  page_end        integer,
  content         text,
  similarity      real
)
language plpgsql stable security invoker
set search_path = public, extensions
as $$
begin
  if auth.uid() is null then
    raise exception 'unauthenticated' using errcode = '28000';
  end if;
  if match_count is null or match_count < 1 or match_count > 20 then
    raise exception 'match_count must be between 1 and 20' using errcode = '22023';
  end if;
  if min_similarity is null or min_similarity < -1 or min_similarity > 1 then
    raise exception 'min_similarity out of range' using errcode = '22023';
  end if;

  return query
    select c.id, c.document_id, d.file_name, d.title, d.department, d.confidentiality,
           c.section_title, c.page_start, c.page_end, c.content,
           (1 - (c.embedding <=> query_embedding))::real as similarity
    from public.document_chunks c
    join public.documents d on d.id = c.document_id
    where 1 - (c.embedding <=> query_embedding) >= min_similarity
    order by c.embedding <=> query_embedding
    limit match_count;
end $$;

revoke all on function public.match_document_chunks(extensions.vector, integer, real) from public, anon;
grant execute on function public.match_document_chunks(extensions.vector, integer, real) to authenticated;
