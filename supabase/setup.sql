-- CADmium rerunnable setup (consolidates migrations 001, 002 and 003).
-- Safe on a fresh project or an already initialized CADmium project.
-- Existing users, models and storage objects are preserved. Only CADmium's
-- named functions, trigger, access policies and grants are refreshed atomically.
-- This is not a general migration of incompatible third-party table schemas.
begin;
do $$
begin
  if to_regtype('public.model_visibility') is null then
    create type public.model_visibility as enum ('private','unlisted','public');
  elsif (select array_agg(e.enumlabel::text order by e.enumsortorder)
         from pg_enum e where e.enumtypid = to_regtype('public.model_visibility'))
        is distinct from array['private','unlisted','public']::text[] then
    raise exception 'Existing public.model_visibility is incompatible with CADmium. No data was changed; do not drop the type.';
  end if;
end; $$;
create table if not exists public.profiles (
  id uuid primary key references auth.users on delete cascade,
  username text not null, avatar_url text, created_at timestamptz not null default now()
);
create table if not exists public.models (
  id uuid primary key default gen_random_uuid(), owner_id uuid not null references public.profiles on delete cascade,
  title text not null check(length(title) between 1 and 140), description text not null default '' check(length(description)<=5000),
  tags text[] not null default '{}', visibility public.model_visibility not null default 'private',
  original_path text not null, original_format text not null, glb_path text not null, thumbnail_path text,
  file_size bigint not null check(file_size between 1 and 104857600), tri_count bigint not null default 0,
  part_count integer not null default 0, bbox jsonb, created_at timestamptz not null default now(),
  check(original_path like owner_id::text || '/%'), check(glb_path like owner_id::text || '/%'),
  check(thumbnail_path is null or thumbnail_path like owner_id::text || '/%')
);
create table if not exists public.saved_models (
  user_id uuid not null references auth.users on delete cascade,
  model_id uuid not null references public.models on delete cascade,
  created_at timestamptz not null default now(), primary key(user_id,model_id)
);
create table if not exists public.annotations (
  id uuid primary key default gen_random_uuid(), model_id uuid not null references public.models on delete cascade,
  author_id uuid not null references auth.users on delete cascade, position jsonb not null, normal jsonb,
  camera_view jsonb not null, text text not null check(length(text) between 1 and 2000), created_at timestamptz default now()
);
create table if not exists public.upload_reservations (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users on delete cascade,
  created_at timestamptz not null default now(), finalized boolean not null default false
);
create index if not exists models_public_created on public.models(created_at desc) where visibility='public';
create index if not exists models_owner on public.models(owner_id,created_at desc);
create index if not exists annotations_model on public.annotations(model_id);
create index if not exists reservations_user_time on public.upload_reservations(user_id,created_at);
alter table public.profiles enable row level security;
alter table public.models enable row level security;
alter table public.saved_models enable row level security;
alter table public.annotations enable row level security;
alter table public.upload_reservations enable row level security;
-- Replace only this application's named policies, never unrelated policies.
-- Remove the legacy broad visibility policy from migration 001 as well.
drop policy if exists "Visible models" on public.models;
drop policy if exists "Profile names are public" on public.profiles;
drop policy if exists "Edit own profile" on public.profiles;
drop policy if exists "Public or owned model lists" on public.models;
drop policy if exists "Edit owned models" on public.models;
drop policy if exists "Delete owned models" on public.models;
drop policy if exists "Read own saves" on public.saved_models;
drop policy if exists "Save visible public model" on public.saved_models;
drop policy if exists "Remove own saves" on public.saved_models;
drop policy if exists "Read visible annotations" on public.annotations;
drop policy if exists "Owners annotate" on public.annotations;
drop policy if exists "Owners remove annotations" on public.annotations;
create policy "Profile names are public" on public.profiles for select using(true);
create policy "Edit own profile" on public.profiles for update using(auth.uid()=id) with check(auth.uid()=id);
create policy "Public or owned model lists" on public.models for select using(visibility='public' or owner_id=auth.uid());
create policy "Edit owned models" on public.models for update using(owner_id=auth.uid()) with check(owner_id=auth.uid());
create policy "Delete owned models" on public.models for delete using(owner_id=auth.uid());
create policy "Read own saves" on public.saved_models for select using(user_id=auth.uid());
create policy "Save visible public model" on public.saved_models for insert with check(user_id=auth.uid() and exists(select 1 from public.models m where m.id=model_id and m.visibility='public'));
create policy "Remove own saves" on public.saved_models for delete using(user_id=auth.uid());
create policy "Read visible annotations" on public.annotations for select using(exists(select 1 from public.models m where m.id=model_id));
create policy "Owners annotate" on public.annotations for insert with check(author_id=auth.uid() and exists(select 1 from public.models m where m.id=model_id and m.owner_id=auth.uid()));
create policy "Owners remove annotations" on public.annotations for delete using(author_id=auth.uid());
create or replace function public.new_profile() returns trigger language plpgsql security definer set search_path=public as $$
begin
  insert into public.profiles(id,username,avatar_url)
  values(new.id,coalesce(nullif(new.raw_user_meta_data->>'username',''),nullif(new.raw_user_meta_data->>'full_name',''),split_part(new.email,'@',1),'Maker'),new.raw_user_meta_data->>'avatar_url')
  on conflict(id) do nothing;
  return new;
end; $$;
drop trigger if exists auth_profile on auth.users;
create trigger auth_profile after insert on auth.users for each row execute procedure public.new_profile();
insert into public.profiles(id,username,avatar_url)
select id,coalesce(nullif(raw_user_meta_data->>'username',''),nullif(raw_user_meta_data->>'full_name',''),split_part(email,'@',1),'Maker'),raw_user_meta_data->>'avatar_url'
from auth.users on conflict(id) do nothing;
create or replace function public.reserve_upload() returns uuid language plpgsql security definer set search_path=public as $$
declare new_id uuid;
begin
  if auth.uid() is null then raise exception 'Sign in required'; end if;
  perform pg_advisory_xact_lock(hashtext(auth.uid()::text));
  if (select count(*) from public.upload_reservations where user_id=auth.uid() and created_at>now()-interval '1 hour')>=10 then raise exception 'Upload limit reached. Try again in an hour.'; end if;
  insert into public.upload_reservations(user_id) values(auth.uid()) returning id into new_id;
  return new_id;
end; $$;
revoke all on function public.reserve_upload() from public;
grant execute on function public.reserve_upload() to authenticated;
create or replace function public.get_visible_model(model_uuid uuid) returns setof public.models
language sql stable security definer set search_path=public as $$
  select * from public.models where id=model_uuid and (visibility in ('public','unlisted') or owner_id=auth.uid());
$$;
revoke all on function public.get_visible_model(uuid) from public;
grant execute on function public.get_visible_model(uuid) to anon,authenticated;
insert into storage.buckets(id,name,public,file_size_limit)
values('models','models',false,104857600)
on conflict(id) do update set public=false,
  file_size_limit=least(coalesce(storage.buckets.file_size_limit,104857600),104857600);
drop policy if exists "Read visible model files" on storage.objects;
drop policy if exists "Delete own assets" on storage.objects;
create policy "Read visible model files" on storage.objects for select using(
  bucket_id='models' and exists(select 1 from public.models m where (name=m.original_path or name=m.glb_path or name=m.thumbnail_path) and (m.owner_id=auth.uid() or m.visibility in ('public','unlisted')))
);
create policy "Delete own assets" on storage.objects for delete using(bucket_id='models' and (storage.foldername(name))[1]=auth.uid()::text);
grant usage on schema public to anon,authenticated,service_role;
grant select on public.profiles,public.models,public.annotations to anon,authenticated;
grant update(username,avatar_url) on public.profiles to authenticated;
grant select,insert,delete on public.saved_models to authenticated;
grant insert,delete on public.annotations to authenticated;
grant delete on public.models to authenticated;
revoke insert,update on public.models from anon,authenticated;
grant update(title,description,tags,visibility) on public.models to authenticated;
revoke all on public.upload_reservations from anon,authenticated;
grant all on public.profiles,public.models,public.saved_models,public.annotations,public.upload_reservations to service_role;
notify pgrst, 'reload schema';
commit;
