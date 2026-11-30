-- LOCAL TEST FIXTURE ONLY. This deliberately resets schemas in a disposable database.
-- Never include this file in a deployment/migration runner or Supabase setup script.
begin;
do $$
begin
  if current_database() !~ '^cadmium_jobs_test(_[a-z0-9_]+)?$'
     or current_setting('cadmium.jobs_test_disposable', true) is distinct from 'yes' then
    raise exception 'Refusing bootstrap outside an explicitly opted-in cadmium_jobs_test database';
  end if;
  if not (select rolsuper from pg_roles where rolname = current_user) then
    raise exception 'The isolated bootstrap needs a local PostgreSQL superuser';
  end if;
end;
$$;

-- These role names model Supabase, not production credentials. Do not change an
-- existing cluster role: all destructive operations below are database-local.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end;
$$;

drop schema if exists public cascade;
drop schema if exists auth cascade;
drop schema if exists storage cascade;
create schema public;
create schema auth;
create schema storage;
grant usage on schema public, auth, storage to anon, authenticated, service_role;

-- The tests SET LOCAL request claims and SET LOCAL ROLE on real connections.
-- No JWT verification is mocked as a security guarantee; that remains Auth/API work.
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;
create function auth.role() returns text language sql stable as $$
  select nullif(current_setting('request.jwt.claim.role', true), '');
$$;
create table auth.users (
  id uuid primary key,
  email text,
  raw_user_meta_data jsonb not null default '{}'
);

-- Only the columns/functions actually referenced by migrations 001-009 are mocked.
-- This is not a Storage server and does not validate, upload, sign, or delete bytes.
create table storage.buckets (
  id text primary key,
  name text not null,
  public boolean not null default false,
  file_size_limit bigint
);
create table storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text not null references storage.buckets(id),
  name text not null,
  metadata jsonb not null default '{}',
  unique (bucket_id, name)
);
create function storage.foldername(name text) returns text[] language sql immutable as $$
  select (string_to_array(name, '/'))[1:cardinality(string_to_array(name, '/')) - 1];
$$;
alter table storage.objects enable row level security;
grant select, delete on storage.objects to anon, authenticated;
grant all on storage.buckets, storage.objects to service_role;
commit;
