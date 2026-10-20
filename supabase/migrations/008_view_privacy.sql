begin;
-- Shared links are non-enumerable. Table listing is owner-only; exact UUID RPC
-- resolves a shared view only after checking current model visibility/blocking.
drop policy if exists "View links inherit model permission" on public.saved_views;
create policy "List own saved views" on public.saved_views for select using(user_id=auth.uid() and public.can_view_model(model_id));
create or replace function public.get_saved_view(view_uuid uuid) returns setof public.saved_views language sql stable security definer set search_path=public as $$
 select * from public.saved_views v where v.id=view_uuid and (v.shared or v.user_id=auth.uid()) and public.can_view_model(v.model_id);
$$;
revoke all on function public.get_saved_view(uuid) from public;grant execute on function public.get_saved_view(uuid) to anon,authenticated;
-- Version lists must not expose unlisted model UUIDs through the version table.
-- Exact-model API is already permission checked before reading versions.
drop policy if exists "Versions inherit current model permission" on public.model_versions;
create policy "Enumerate only listed or owned revisions" on public.model_versions for select using(exists(select 1 from public.models m where m.id=model_id and (m.visibility='public' or m.owner_id=auth.uid())) and public.can_view_model(model_id));
create or replace function public.version_matches_model(version_uuid uuid,model_uuid uuid) returns boolean language sql stable security definer set search_path=public as $$ select public.can_view_model(model_uuid) and exists(select 1 from public.model_versions where id=version_uuid and model_id=model_uuid); $$;
revoke all on function public.version_matches_model(uuid,uuid) from public;grant execute on function public.version_matches_model(uuid,uuid) to authenticated;
drop policy if exists "Save permitted view" on public.saved_views;
create policy "Save permitted view" on public.saved_views for insert to authenticated with check(user_id=auth.uid() and public.can_view_model(model_id) and (version_id is null or public.version_matches_model(version_id,model_id)));
notify pgrst,'reload schema';
commit;
