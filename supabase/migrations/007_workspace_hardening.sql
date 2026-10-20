begin;
-- Block relationships are private. Only participants (or service operators)
-- may evaluate a pair; arbitrary authenticated callers cannot probe the graph.
create or replace function public.users_blocked(a uuid,b uuid) returns boolean language sql stable security definer set search_path=public as $$
 select (a=auth.uid() or b=auth.uid() or auth.role()='service_role') and exists(select 1 from public.blocks where (blocker_id=a and blocked_id=b) or (blocker_id=b and blocked_id=a));
$$;
-- Return false, not NULL, for signed-out callers so public access is unchanged.
create or replace function public.users_blocked(a uuid,b uuid) returns boolean language sql stable security definer set search_path=public as $$
 select coalesce(a=auth.uid() or b=auth.uid() or auth.role()='service_role',false) and exists(select 1 from public.blocks where (blocker_id=a and blocked_id=b) or (blocker_id=b and blocked_id=a));
$$;
create or replace function public.guard_workspace_limits() returns trigger language plpgsql security definer set search_path=public as $$
begin
 if tg_table_name='saved_views' then
  perform pg_advisory_xact_lock(hashtext('views:'||new.user_id::text));
  if(select count(*) from public.saved_views where user_id=new.user_id)>=500 then raise exception 'Saved view limit reached';end if;
 elsif tg_table_name='collections' then
  perform pg_advisory_xact_lock(hashtext('collections:'||new.user_id::text));
  if(select count(*) from public.collections where user_id=new.user_id)>=200 then raise exception 'Collection limit reached';end if;
 end if;
 return new;
end $$;
revoke all on function public.guard_workspace_limits() from public;
create trigger saved_view_limit before insert on public.saved_views for each row execute function public.guard_workspace_limits();
create trigger collection_limit before insert on public.collections for each row execute function public.guard_workspace_limits();
notify pgrst,'reload schema';
commit;
