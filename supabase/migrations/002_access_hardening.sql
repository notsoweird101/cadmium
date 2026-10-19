-- Unlisted models are retrievable by a known UUID, not enumerable through list APIs.
drop policy "Visible models" on public.models;
create policy "Public or owned model lists" on public.models for select using (visibility = 'public' or owner_id = auth.uid());
create function public.get_visible_model(model_uuid uuid) returns setof public.models
language sql stable security definer set search_path = public as $$
  select * from public.models where id = model_uuid and (visibility in ('public','unlisted') or owner_id = auth.uid());
$$;
revoke all on function public.get_visible_model(uuid) from public;
grant execute on function public.get_visible_model(uuid) to anon, authenticated;
-- A client must never swap a validated file path for a pending, unvalidated upload.
revoke update on public.models from anon, authenticated;
grant update(title, description, tags, visibility) on public.models to authenticated;
-- The storage SELECT policy from 001 now inherits public/owner RLS. Unlisted
-- downloads pass through the server's exact-ID authorization and 60-second URL.