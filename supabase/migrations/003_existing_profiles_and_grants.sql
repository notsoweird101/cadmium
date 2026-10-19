-- Accounts may have been created before the app schema was initialized.
-- Backfill only missing profiles; never overwrite an existing user's choices.
create or replace function public.new_profile() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles(id, username, avatar_url)
  values (new.id,
    coalesce(nullif(new.raw_user_meta_data->>'username',''), nullif(new.raw_user_meta_data->>'full_name',''), split_part(new.email,'@',1), 'Maker'),
    new.raw_user_meta_data->>'avatar_url')
  on conflict (id) do nothing;
  return new;
end; $$;
insert into public.profiles(id, username, avatar_url)
select id, coalesce(nullif(raw_user_meta_data->>'username',''), nullif(raw_user_meta_data->>'full_name',''), split_part(email,'@',1), 'Maker'), raw_user_meta_data->>'avatar_url'
from auth.users on conflict (id) do nothing;

-- Explicit grants avoid relying on a project's default-privilege settings.
grant usage on schema public to anon, authenticated, service_role;
grant select on public.profiles, public.models, public.annotations to anon, authenticated;
grant update(username, avatar_url) on public.profiles to authenticated;
grant select, insert, delete on public.saved_models to authenticated;
grant insert, delete on public.annotations to authenticated;
grant delete on public.models to authenticated;
revoke insert, update on public.models from anon, authenticated;
grant update(title, description, tags, visibility) on public.models to authenticated;
revoke all on public.upload_reservations from anon, authenticated;
grant all on public.profiles, public.models, public.saved_models, public.annotations, public.upload_reservations to service_role;
notify pgrst, 'reload schema';