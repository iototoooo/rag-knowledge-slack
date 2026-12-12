-- ローカル検証専用 (PGlite): Supabase が提供する最小限の前提を再現する。
-- 本番 Supabase には適用しない。
create schema if not exists extensions;
create extension if not exists vector with schema extensions;

create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;

grant usage on schema public, extensions to anon, authenticated, service_role;

create schema auth;
grant usage on schema auth to anon, authenticated, service_role;

create table auth.users (
  id    uuid primary key,
  email text unique
);

-- Supabase の auth.uid() と同じく、検証済み JWT クレーム (request.jwt.claims) の sub を返す
create function auth.uid() returns uuid
language sql stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
  )::uuid
$$;

-- 本番では Supabase Auth (Admin API) がユーザーを管理する。ローカルでは service_role で作成する
grant select, insert, update, delete on auth.users to service_role;
