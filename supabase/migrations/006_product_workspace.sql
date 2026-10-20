-- Product workspace: additive schema, shared visibility boundaries, durable jobs.
-- Keep old assets/versions; never drop/reseed models or auth accounts.
begin;
alter table public.profiles add column if not exists notify_following boolean not null default false;
alter table public.profiles add column if not exists notifications_seen_at timestamptz not null default now();
alter table public.profiles add column if not exists deletion_requested_at timestamptz;
alter table public.models add column if not exists version_number integer not null default 1;
alter table public.models add column if not exists opening_view jsonb;
create table if not exists public.blocks(blocker_id uuid not null references public.profiles on delete cascade,blocked_id uuid not null references public.profiles on delete cascade,created_at timestamptz default now(),primary key(blocker_id,blocked_id),check(blocker_id<>blocked_id));
alter table public.blocks enable row level security;
create policy "Own block list" on public.blocks for all to authenticated using(blocker_id=auth.uid()) with check(blocker_id=auth.uid());
grant select,insert,delete on public.blocks to authenticated;grant all on public.blocks to service_role;
create or replace function public.users_blocked(a uuid,b uuid) returns boolean language sql stable security definer set search_path=public as $$ select exists(select 1 from public.blocks where (blocker_id=a and blocked_id=b) or (blocker_id=b and blocked_id=a)); $$;
revoke all on function public.users_blocked(uuid,uuid) from public;grant execute on function public.users_blocked(uuid,uuid) to anon,authenticated,service_role;
create or replace function public.can_view_model(model_uuid uuid) returns boolean language sql stable security definer set search_path=public as $$
 select exists(select 1 from public.models m join public.profiles p on p.id=m.owner_id where m.id=model_uuid and p.deletion_requested_at is null and (m.visibility in ('public','unlisted') or m.owner_id=auth.uid()) and not public.users_blocked(auth.uid(),m.owner_id));
$$;
revoke all on function public.can_view_model(uuid) from public;grant execute on function public.can_view_model(uuid) to anon,authenticated,service_role;
create or replace function public.get_visible_model(model_uuid uuid) returns setof public.models language sql stable security definer set search_path=public as $$ select * from public.models where id=model_uuid and public.can_view_model(id); $$;
drop policy if exists "Public or owned model lists" on public.models;
create policy "Public or owned model lists" on public.models for select using((visibility='public' or owner_id=auth.uid()) and public.can_view_model(id));
create table if not exists public.model_versions(
 id uuid primary key default gen_random_uuid(),model_id uuid not null references public.models on delete cascade,number integer not null,
 label text not null check(length(label) between 1 and 80),notes text not null default '' check(length(notes)<=2000),
 original_path text not null,original_format text not null,source_files jsonb not null default '[]',glb_path text not null,thumbnail_path text,
 file_size bigint not null,tri_count bigint not null default 0,part_count integer not null default 0,bbox jsonb,created_at timestamptz not null default now(),unique(model_id,number)
);
alter table public.model_versions enable row level security;
create policy "Versions inherit current model permission" on public.model_versions for select using(public.can_view_model(model_id));
grant select on public.model_versions to anon,authenticated;grant all on public.model_versions to service_role;
insert into public.model_versions(model_id,number,label,original_path,original_format,source_files,glb_path,thumbnail_path,file_size,tri_count,part_count,bbox,created_at)
 select id,1,'Initial version',original_path,original_format,source_files,glb_path,thumbnail_path,file_size,tri_count,part_count,bbox,created_at from public.models on conflict(model_id,number) do nothing;
create or replace function public.initial_model_version() returns trigger language plpgsql security definer set search_path=public as $$ begin
 insert into public.model_versions(model_id,number,label,original_path,original_format,source_files,glb_path,thumbnail_path,file_size,tri_count,part_count,bbox)
 values(new.id,1,'Initial version',new.original_path,new.original_format,new.source_files,new.glb_path,new.thumbnail_path,new.file_size,new.tri_count,new.part_count,new.bbox);return new;end $$;
create trigger initial_model_version after insert on public.models for each row execute function public.initial_model_version();
revoke all on function public.initial_model_version() from public;
-- Snapshot and latest-pointer update under one row lock. Only server may invoke.
create or replace function public.commit_model_revision(p_model uuid,p_owner uuid,p_reservation uuid,p_payload jsonb,p_label text,p_notes text,p_expected integer) returns uuid language plpgsql security definer set search_path=public as $$
declare m public.models;v uuid;begin
 select * into m from public.models where id=p_model and owner_id=p_owner for update;
 if m.id is null then raise exception 'Model not found';end if;
 if m.version_number<>p_expected then raise exception 'A newer revision was uploaded. Reload before retrying.';end if;
 if not exists(select 1 from public.upload_reservations where id=p_reservation and user_id=p_owner and not finalized and created_at>now()-interval '24 hours') then raise exception 'Reservation unavailable';end if;
 insert into public.model_versions(model_id,number,label,notes,original_path,original_format,source_files,glb_path,thumbnail_path,file_size,tri_count,part_count,bbox)
 values(p_model,m.version_number+1,p_label,p_notes,p_payload->>'original_path',p_payload->>'original_format',p_payload->'source_files',p_payload->>'glb_path',p_payload->>'thumbnail_path',(p_payload->>'file_size')::bigint,(p_payload->>'tri_count')::bigint,(p_payload->>'part_count')::integer,p_payload->'bbox') returning id into v;
 update public.models set version_number=version_number+1,opening_view=null,original_path=p_payload->>'original_path',original_format=p_payload->>'original_format',source_files=p_payload->'source_files',glb_path=p_payload->>'glb_path',thumbnail_path=p_payload->>'thumbnail_path',file_size=(p_payload->>'file_size')::bigint,tri_count=(p_payload->>'tri_count')::bigint,part_count=(p_payload->>'part_count')::integer,bbox=p_payload->'bbox' where id=p_model;
 update public.upload_reservations set finalized=true where id=p_reservation;return v;
end $$;
revoke all on function public.commit_model_revision(uuid,uuid,uuid,jsonb,text,text,integer) from public,anon,authenticated;
grant execute on function public.commit_model_revision(uuid,uuid,uuid,jsonb,text,text,integer) to service_role;
create table public.saved_views(id uuid primary key default gen_random_uuid(),model_id uuid not null references public.models on delete cascade,version_id uuid references public.model_versions on delete cascade,user_id uuid not null references public.profiles on delete cascade,title text not null check(length(title) between 1 and 80),state jsonb not null,shared boolean not null default false,created_at timestamptz default now(),check(pg_column_size(state)<262144));
alter table public.saved_views enable row level security;
create policy "View links inherit model permission" on public.saved_views for select using((user_id=auth.uid() or shared) and public.can_view_model(model_id));
create policy "Save permitted view" on public.saved_views for insert to authenticated with check(user_id=auth.uid() and public.can_view_model(model_id) and (version_id is null or exists(select 1 from public.model_versions v where v.id=version_id and v.model_id=saved_views.model_id)));
create policy "Remove own view" on public.saved_views for delete using(user_id=auth.uid());
grant select on public.saved_views to anon,authenticated;grant insert,delete on public.saved_views to authenticated;grant all on public.saved_views to service_role;
create table public.collections(id uuid primary key default gen_random_uuid(),user_id uuid not null references public.profiles on delete cascade,title text not null check(length(title) between 1 and 80),created_at timestamptz default now());
create table public.collection_items(collection_id uuid references public.collections on delete cascade,model_id uuid references public.models on delete cascade,created_at timestamptz default now(),primary key(collection_id,model_id));
alter table public.collections enable row level security;alter table public.collection_items enable row level security;
create policy "Own collections" on public.collections for all using(user_id=auth.uid()) with check(user_id=auth.uid());
create policy "Own collection items" on public.collection_items for all using(exists(select 1 from public.collections c where c.id=collection_id and c.user_id=auth.uid())) with check(exists(select 1 from public.collections c where c.id=collection_id and c.user_id=auth.uid()) and public.can_view_model(model_id));
grant select,insert,delete on public.collections,public.collection_items to authenticated;grant all on public.collections,public.collection_items to service_role;
create table public.recent_models(user_id uuid references public.profiles on delete cascade,model_id uuid references public.models on delete cascade,viewed_at timestamptz not null default now(),primary key(user_id,model_id));
alter table public.recent_models enable row level security;
create policy "Own recent models" on public.recent_models for all using(user_id=auth.uid()) with check(user_id=auth.uid() and public.can_view_model(model_id));
grant select,insert,update,delete on public.recent_models to authenticated;grant all on public.recent_models to service_role;
create table public.reports(id uuid primary key default gen_random_uuid(),reporter_id uuid references public.profiles on delete set null,model_id uuid references public.models on delete set null,reported_user uuid references public.profiles on delete set null,reason text not null check(length(reason) between 10 and 2000),status text not null default 'open',created_at timestamptz not null default now());
alter table public.reports enable row level security;
create policy "Read own report" on public.reports for select using(reporter_id=auth.uid());
grant select on public.reports to authenticated;grant all on public.reports to service_role;
create table public.maintenance_jobs(id uuid primary key default gen_random_uuid(),kind text not null check(kind in ('storage','account','avatar')),user_id uuid,subject_id uuid,paths jsonb not null default '[]',status text not null default 'pending',attempts integer not null default 0,created_at timestamptz not null default now(),updated_at timestamptz not null default now());
alter table public.maintenance_jobs enable row level security;revoke all on public.maintenance_jobs from anon,authenticated;grant all on public.maintenance_jobs to service_role;
-- Durable cleanup also covers model deletion outside the application API.
create or replace function public.enqueue_model_cleanup() returns trigger language plpgsql security definer set search_path=public as $$
declare paths jsonb;begin
 select jsonb_agg(distinct p) into paths from(
 select old.original_path p union select old.glb_path union select old.thumbnail_path
 union select f->>'path' from jsonb_array_elements(old.source_files) f
 union select original_path from public.model_versions where model_id=old.id
 union select glb_path from public.model_versions where model_id=old.id
 union select thumbnail_path from public.model_versions where model_id=old.id
 union select f->>'path' from public.model_versions v cross join lateral jsonb_array_elements(v.source_files) f where v.model_id=old.id
 )q where p is not null and p like old.owner_id::text||'/%';
 insert into public.maintenance_jobs(kind,user_id,subject_id,paths)values('storage',old.owner_id,old.id,coalesce(paths,'[]'));return old;end $$;
create trigger model_cleanup before delete on public.models for each row execute function public.enqueue_model_cleanup();revoke all on function public.enqueue_model_cleanup() from public;
create or replace function public.model_storage_usage() returns bigint language sql stable security definer set search_path=public as $$
 select coalesce(sum((metadata->>'size')::bigint),0) from storage.objects where bucket_id='models' and (storage.foldername(name))[1]=auth.uid()::text;
$$;
revoke all on function public.model_storage_usage() from public;grant execute on function public.model_storage_usage() to authenticated;
-- Replace the broad metadata listing policy with the same current permissions.
drop policy if exists "Read visible model files" on storage.objects;
create policy "Read visible model files" on storage.objects for select using(bucket_id='models' and exists(select 1 from public.models m where public.can_view_model(m.id) and (name=m.original_path or name=m.glb_path or name=m.thumbnail_path)));
drop policy if exists "Follow as yourself" on public.follows;
create policy "Follow as yourself" on public.follows for insert to authenticated with check(follower_id=auth.uid() and not public.users_blocked(follower_id,followed_id) and exists(select 1 from public.profiles p where p.id=followed_id and p.handle is not null and p.deletion_requested_at is null));
-- Separate deletion status from editable profile preferences.
grant update(notify_following,notifications_seen_at) on public.profiles to authenticated;
create or replace function public.search_profiles(search_text text default '',page_offset integer default 0) returns table(id uuid,handle text,username text,avatar_url text,bio text) language sql stable security invoker set search_path=public as $$
 select p.id,p.handle,p.username,p.avatar_url,p.bio from public.profiles p where p.handle is not null and p.deletion_requested_at is null and not public.users_blocked(auth.uid(),p.id) and (strpos(lower(p.handle),lower(left(coalesce(search_text,''),60)))>0 or strpos(lower(p.username),lower(left(coalesce(search_text,''),60)))>0) order by p.handle limit 24 offset greatest(0,least(page_offset,10000));
$$;
create or replace function public.request_account_deletion() returns void language plpgsql security definer set search_path=public as $$ begin
 if auth.uid() is null then raise exception 'Sign in required';end if;
 update public.profiles set deletion_requested_at=now() where id=auth.uid();
 update public.models set visibility='private' where owner_id=auth.uid();
 if not exists(select 1 from public.maintenance_jobs where kind='account' and user_id=auth.uid() and status<>'done') then insert into public.maintenance_jobs(kind,user_id) values('account',auth.uid());end if;
end $$;
revoke all on function public.request_account_deletion() from public;grant execute on function public.request_account_deletion() to authenticated;
create table public.client_error_counts(user_id uuid references auth.users on delete cascade,day date default current_date,code text check(code in ('runtime','promise','model-load','webgl')),count integer not null default 1,primary key(user_id,day,code));
alter table public.client_error_counts enable row level security;revoke all on public.client_error_counts from anon,authenticated;grant all on public.client_error_counts to service_role;
create or replace function public.record_client_error(error_code text) returns void language plpgsql security definer set search_path=public as $$ begin
 if auth.uid() is null or error_code not in ('runtime','promise','model-load','webgl') then return;end if;
 insert into public.client_error_counts(user_id,code)values(auth.uid(),error_code) on conflict(user_id,day,code)do update set count=least(client_error_counts.count+1,100);
end $$;
revoke all on function public.record_client_error(text) from public;grant execute on function public.record_client_error(text) to authenticated;
notify pgrst,'reload schema';
commit;
