-- Additive: retain auth users/models, keep activity for the owner's history.
-- Public contribution counts include only currently public models; no private
-- or unlisted upload timestamps leak through the profile's activity grid.
begin;
alter table public.profiles add column if not exists avatar_public_id text;
create table if not exists public.upload_events (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references public.profiles(id) on delete cascade,
 model_id uuid unique references public.models(id) on delete set null,
 uploaded_at timestamptz not null default now()
);
create index if not exists upload_events_user_date on public.upload_events(user_id,uploaded_at);
alter table public.upload_events enable row level security;
drop policy if exists "Own or public upload activity" on public.upload_events;
create policy "Own or public upload activity" on public.upload_events for select using(user_id=auth.uid() or exists(select 1 from public.models m where m.id=model_id and m.visibility='public'));
revoke all on public.upload_events from anon,authenticated;
grant select on public.upload_events to anon,authenticated;
grant all on public.upload_events to service_role;
create or replace function public.record_model_upload() returns trigger language plpgsql security definer set search_path=public as $$ begin
 insert into public.upload_events(user_id,model_id,uploaded_at) values(new.owner_id,new.id,new.created_at) on conflict(model_id) do nothing; return new;
end $$;
revoke all on function public.record_model_upload() from public;
drop trigger if exists model_upload_activity on public.models;
create trigger model_upload_activity after insert on public.models for each row execute function public.record_model_upload();
insert into public.upload_events(user_id,model_id,uploaded_at) select owner_id,id,created_at from public.models on conflict(model_id) do nothing;
create or replace function public.get_upload_activity(profile_id uuid) returns table("day" text,uploads bigint) language sql stable security invoker set search_path=public as $$
 select to_char(uploaded_at at time zone 'UTC','YYYY-MM-DD') as "day",count(*) as uploads from public.upload_events
 where user_id=profile_id and uploaded_at >= (date_trunc('day',now() at time zone 'UTC') at time zone 'UTC') - interval '364 days'
 group by 1 order by 1;
$$;
revoke all on function public.get_upload_activity(uuid) from public;
grant execute on function public.get_upload_activity(uuid) to anon,authenticated;

-- Cloudinary replacements are performed only by a validated server upload.
revoke update on public.profiles from anon,authenticated;
revoke update(avatar_url,avatar_public_id) on public.profiles from anon,authenticated;
grant update(username,handle,bio) on public.profiles to authenticated;
create table if not exists public.avatar_upload_requests(id uuid primary key default gen_random_uuid(),user_id uuid not null references auth.users on delete cascade,created_at timestamptz not null default now());
create index if not exists avatar_requests_user_date on public.avatar_upload_requests(user_id,created_at);
alter table public.avatar_upload_requests enable row level security;
revoke all on public.avatar_upload_requests from anon,authenticated;
grant all on public.avatar_upload_requests to service_role;
create or replace function public.reserve_avatar_upload() returns void language plpgsql security definer set search_path=public as $$ begin
 if auth.uid() is null then raise exception 'Sign in required'; end if;
 perform pg_advisory_xact_lock(hashtext('avatar:'||auth.uid()::text));
 delete from public.avatar_upload_requests where user_id=auth.uid() and created_at<now()-interval '1 day';
 if(select count(*) from public.avatar_upload_requests where user_id=auth.uid() and created_at>now()-interval '1 hour')>=5 then raise exception 'Profile photo limit reached. Try again in an hour.';end if;
 insert into public.avatar_upload_requests(user_id) values(auth.uid());
end $$;
revoke all on function public.reserve_avatar_upload() from public;
grant execute on function public.reserve_avatar_upload() to authenticated;
notify pgrst,'reload schema';
commit;
