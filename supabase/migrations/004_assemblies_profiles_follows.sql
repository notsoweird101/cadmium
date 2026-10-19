-- Additive release: preserve existing models, profiles, storage and auth users.
-- Username remains the display name; optional unique lowercase handle is the
-- searchable @username. Existing duplicate names are not silently renamed.
begin;
alter table public.models add column if not exists source_files jsonb not null default '[]'::jsonb;
alter table public.upload_reservations add column if not exists request_payload jsonb;
alter table public.profiles add column if not exists handle text;
alter table public.profiles add column if not exists bio text not null default '';
do $$ begin
  if not exists(select 1 from pg_constraint where conname='profiles_handle_format' and conrelid='public.profiles'::regclass) then
    alter table public.profiles add constraint profiles_handle_format check(handle is null or handle ~ '^[a-z][a-z0-9_]{2,29}$');
    alter table public.profiles add constraint profiles_bio_length check(length(bio)<=500);
    alter table public.models add constraint models_source_files_array check(jsonb_typeof(source_files)='array' and jsonb_array_length(source_files)<=32);
  end if;
end $$;
create unique index if not exists profiles_handle_unique on public.profiles(handle) where handle is not null;
create table if not exists public.follows (
  follower_id uuid not null references public.profiles(id) on delete cascade,
  followed_id uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key(follower_id,followed_id), check(follower_id<>followed_id)
);
create index if not exists follows_followed on public.follows(followed_id);
alter table public.follows enable row level security;
drop policy if exists "Public follow graph" on public.follows;
drop policy if exists "Follow as yourself" on public.follows;
drop policy if exists "Unfollow as yourself" on public.follows;
create policy "Public follow graph" on public.follows for select using(true);
create policy "Follow as yourself" on public.follows for insert to authenticated with check(follower_id=auth.uid() and exists(select 1 from public.profiles p where p.id=followed_id and p.handle is not null));
create policy "Unfollow as yourself" on public.follows for delete to authenticated using(follower_id=auth.uid());
grant select on public.follows to anon,authenticated;
grant insert,delete on public.follows to authenticated;
grant all on public.follows to service_role;
grant update(handle,bio) on public.profiles to authenticated;
-- Do not expand browser UPDATE/INSERT privileges on model source metadata.
revoke update(source_files) on public.models from anon,authenticated;

-- Literal substring search avoids SQL/filter injection and wildcard surprises.
create or replace function public.search_profiles(search_text text default '', page_offset integer default 0)
returns table(id uuid,handle text,username text,avatar_url text,bio text)
language sql stable security invoker set search_path=public as $$
  select p.id,p.handle,p.username,p.avatar_url,p.bio from public.profiles p
  where p.handle is not null and (strpos(lower(p.handle),lower(left(coalesce(search_text,''),60)))>0
    or strpos(lower(p.username),lower(left(coalesce(search_text,''),60)))>0)
  order by p.handle limit 24 offset greatest(0,least(coalesce(page_offset,0),10000));
$$;
revoke all on function public.search_profiles(text,integer) from public;
grant execute on function public.search_profiles(text,integer) to anon,authenticated;

-- F3D conversion orchestration is server-only; cloud jobs must be owner-scoped.
create table if not exists public.cad_conversion_jobs (
  id uuid primary key references public.upload_reservations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  source_path text not null, source_size bigint not null check(source_size between 1 and 104857600),
  status text not null default 'uploaded' check(status in ('uploaded','starting','translating','ready','failed')),
  aps_object_key text, aps_urn text, derivative_path text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  check(source_path like user_id::text || '/%')
);
alter table public.cad_conversion_jobs enable row level security;
revoke all on public.cad_conversion_jobs from anon,authenticated;
grant all on public.cad_conversion_jobs to service_role;
notify pgrst, 'reload schema';
commit;
