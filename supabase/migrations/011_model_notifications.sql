-- This pre-FastAPI release does not use migration 009 (worker jobs). Apply 010 first.
-- Persist model events in the same transaction as publication. Realtime only
-- sends an empty refresh signal; missed signals do not lose inbox entries.
begin;

create table public.cadmium_model_notifications (
  id bigint generated always as identity (maxvalue 9007199254740991) primary key,
  recipient_id uuid not null references public.profiles(id) on delete cascade,
  model_id uuid not null references public.models(id) on delete cascade,
  version integer not null check (version > 0),
  kind text not null check (kind in ('upload_ready', 'following_posted')),
  created_at timestamptz not null default pg_catalog.statement_timestamp(),
  read_at timestamptz,
  unique (recipient_id, model_id, version, kind)
);
create index cadmium_inbox_page on public.cadmium_model_notifications (recipient_id, id desc);
create index cadmium_inbox_unread on public.cadmium_model_notifications (recipient_id, id desc) where read_at is null;
create index cadmium_inbox_by_model on public.cadmium_model_notifications (model_id);
create index cadmium_inbox_expiry on public.cadmium_model_notifications (created_at, id);
alter table public.cadmium_model_notifications enable row level security;
revoke all on public.cadmium_model_notifications from public, anon, authenticated, service_role;
revoke all on sequence public.cadmium_model_notifications_id_seq from public, anon, authenticated, service_role;
-- Preserve every existing user's decision. New members can opt out in their workspace.
alter table public.profiles alter column notify_following set default true;

create function cadmium_private.follow_notification_visible(p_recipient uuid, p_owner uuid)
returns boolean language sql stable set search_path = pg_catalog, pg_temp as $$
  select public.cadmium_is_active(p_owner)
    and exists (select 1 from public.profiles p where p.id = p_recipient and p.notify_following)
    and exists (select 1 from public.follows f where f.follower_id = p_recipient and f.followed_id = p_owner)
    and not exists (select 1 from public.blocks b where (b.blocker_id, b.blocked_id) in (
      (p_recipient, p_owner), (p_owner, p_recipient)
    ));
$$;
revoke all on function cadmium_private.follow_notification_visible(uuid, uuid) from public, anon, authenticated, service_role;

create function cadmium_private.model_notification_trigger()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_owner_event boolean := true;
  v_publication boolean := new.visibility = 'public';
  v_recipient uuid;
begin
  if tg_op = 'UPDATE' then
    v_owner_event := new.version_number > old.version_number;
    v_publication := v_publication and (v_owner_event or old.visibility <> 'public');
  end if;
  if not (v_owner_event or v_publication) or not public.cadmium_is_active(new.owner_id) then
    return new;
  end if;

  -- An owner sees completion for any visibility, but only when a model or
  -- revision actually commits. Replays and unrelated edits have no new effect.
  if v_owner_event then
    insert into public.cadmium_model_notifications (recipient_id, model_id, version, kind)
      values (new.owner_id, new.id, new.version_number, 'upload_ready') on conflict do nothing;
    if found then perform public.cadmium_signal('cadmium:user:' || new.owner_id::text); end if;
  end if;

  if v_publication then
    for v_recipient in
      insert into public.cadmium_model_notifications (recipient_id, model_id, version, kind)
      select f.follower_id, new.id, new.version_number, 'following_posted'
      from public.follows f join public.profiles p on p.id = f.follower_id
      where f.followed_id = new.owner_id and p.notify_following
        and public.cadmium_is_active(f.follower_id)
        and not exists (select 1 from public.blocks b where (b.blocker_id, b.blocked_id) in (
          (f.follower_id, new.owner_id), (new.owner_id, f.follower_id)
        ))
      on conflict do nothing returning recipient_id
    loop
      perform public.cadmium_signal('cadmium:user:' || v_recipient::text);
    end loop;
  end if;
  return new;
end;
$$;
revoke all on function cadmium_private.model_notification_trigger() from public, anon, authenticated, service_role;
create trigger model_inbox_events after insert or update of version_number, visibility on public.models
  for each row execute function cadmium_private.model_notification_trigger();

create function public.cadmium_list_notifications(p_before bigint default null)
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_recipient uuid := auth.uid();
  v_items jsonb;
  v_before bigint;
  v_unread bigint;
  v_enabled boolean;
begin
  if not public.cadmium_is_active(v_recipient) then raise sqlstate 'PT401' using message = 'Sign in required.'; end if;
  if p_before is not null and (p_before < 1 or p_before > 9007199254740991) then
    raise sqlstate 'PT400' using message = 'Invalid inbox cursor.';
  end if;
  select p.notify_following into v_enabled from public.profiles p where p.id = v_recipient;

  -- Recheck everything with the current model, relationship and preference.
  -- The stored notification has no historical private title or asset path.
  with page as (
    select n.id, n.model_id, n.version, n.kind, n.created_at, n.read_at, m.title,
      p.username, v.id as version_id
    from public.cadmium_model_notifications n join public.models m on m.id = n.model_id
    join public.profiles p on p.id = m.owner_id
    left join public.model_versions v on v.model_id = m.id and v.number = n.version
    where n.recipient_id = v_recipient and n.id < coalesce(p_before, 9007199254740992)
      and ((n.kind = 'upload_ready' and m.owner_id = v_recipient)
        or (n.kind = 'following_posted' and m.visibility = 'public' and v_enabled
          and cadmium_private.follow_notification_visible(v_recipient, m.owner_id)))
    order by n.id desc limit 31
  ), visible_page as (select * from page order by id desc limit 30)
  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'id', id, 'kind', kind, 'modelId', model_id, 'modelTitle', title, 'version', version,
    'versionId', version_id, 'authorName', username, 'createdAt', created_at, 'readAt', read_at
  ) order by id desc), '[]'::jsonb),
    case when (select count(*) from page) = 31 then min(id) end
  into v_items, v_before from visible_page;

  select count(*) into v_unread from (
    select 1 from public.cadmium_model_notifications n join public.models m on m.id = n.model_id
    where n.recipient_id = v_recipient and n.read_at is null
      and ((n.kind = 'upload_ready' and m.owner_id = v_recipient)
        or (n.kind = 'following_posted' and m.visibility = 'public' and v_enabled
          and cadmium_private.follow_notification_visible(v_recipient, m.owner_id)))
    order by n.id desc limit 100
  ) as unread;
  return pg_catalog.jsonb_build_object('items', v_items, 'unread', v_unread, 'followingEnabled', v_enabled, 'nextBefore', v_before);
end;
$$;

create function public.cadmium_read_notifications(p_ids bigint[])
returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_recipient uuid := auth.uid();
begin
  if not public.cadmium_is_active(v_recipient) then raise sqlstate 'PT401' using message = 'Sign in required.'; end if;
  if p_ids is null or pg_catalog.cardinality(p_ids) not between 1 and 30 then
    raise sqlstate 'PT400' using message = 'Choose up to 30 inbox entries.';
  end if;
  update public.cadmium_model_notifications n set read_at = pg_catalog.statement_timestamp()
    where n.recipient_id = v_recipient and n.id = any(p_ids) and n.read_at is null;
  if found then perform public.cadmium_signal('cadmium:user:' || v_recipient::text); end if;
  return '{"ok":true}'::jsonb;
end;
$$;

create function public.cadmium_prune_model_notifications()
returns integer language sql security definer set search_path = pg_catalog, pg_temp as $$
  with expired as (
    select id from public.cadmium_model_notifications
    where created_at < pg_catalog.statement_timestamp() - interval '90 days'
    order by created_at, id limit 5000 for update skip locked
  ), removed as (
    delete from public.cadmium_model_notifications where id in (select id from expired) returning 1
  ) select count(*)::integer from removed;
$$;

revoke all on function public.cadmium_list_notifications(bigint), public.cadmium_read_notifications(bigint[]),
  public.cadmium_prune_model_notifications() from public, anon, authenticated, service_role;
grant execute on function public.cadmium_list_notifications(bigint), public.cadmium_read_notifications(bigint[]) to authenticated;
grant execute on function public.cadmium_prune_model_notifications() to service_role;

-- A retry after a lost response returns the same receipt for initial uploads
-- and revisions. PostgreSQL commits the model/version, receipt and notifications
-- together; a caller must still validate uploaded storage bytes before invoking.
alter table public.upload_reservations add column result_model_id uuid, add column result_version_id uuid;

create function public.cadmium_finalize_upload(p_reservation uuid, p_owner uuid, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_res public.upload_reservations;
  v_revision jsonb;
  v_model uuid;
  v_version uuid;
begin
  if not public.cadmium_is_active(p_owner) then raise sqlstate 'PT401' using message = 'Sign in required.'; end if;
  select * into v_res from public.upload_reservations where id = p_reservation and user_id = p_owner for update;
  if not found then raise sqlstate 'PT404' using message = 'Upload reservation not found.'; end if;
  if v_res.result_model_id is not null then
    return pg_catalog.jsonb_build_object('id', v_res.result_model_id, 'versionId', v_res.result_version_id);
  end if;
  if v_res.finalized or v_res.created_at <= pg_catalog.statement_timestamp() - interval '24 hours' then
    raise sqlstate 'PT409' using message = 'Upload reservation expired or already used.';
  end if;
  v_revision := v_res.request_payload -> 'revision';
  if pg_catalog.jsonb_typeof(v_revision) = 'object' then
    v_model := (v_revision ->> 'modelId')::uuid;
    v_version := public.commit_model_revision(v_model, p_owner, p_reservation, p_payload,
      v_revision ->> 'label', v_revision ->> 'notes', (v_revision ->> 'expected')::integer);
  else
    v_model := p_reservation;
    insert into public.models (id, owner_id, title, description, tags, visibility, original_path,
      original_format, source_files, glb_path, thumbnail_path, file_size, tri_count, part_count, bbox)
    values (v_model, p_owner, p_payload ->> 'title', p_payload ->> 'description',
      array(select pg_catalog.jsonb_array_elements_text(p_payload -> 'tags')),
      (p_payload ->> 'visibility')::public.model_visibility, p_payload ->> 'original_path',
      p_payload ->> 'original_format', p_payload -> 'source_files', p_payload ->> 'glb_path',
      p_payload ->> 'thumbnail_path', (p_payload ->> 'file_size')::bigint,
      (p_payload ->> 'tri_count')::bigint, (p_payload ->> 'part_count')::integer, p_payload -> 'bbox');
    select id into strict v_version from public.model_versions where model_id = v_model and number = 1;
  end if;
  update public.upload_reservations set finalized = true, result_model_id = v_model, result_version_id = v_version
    where id = p_reservation;
  return pg_catalog.jsonb_build_object('id', v_model, 'versionId', v_version);
end;
$$;
revoke all on function public.cadmium_finalize_upload(uuid, uuid, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.cadmium_finalize_upload(uuid, uuid, jsonb) to service_role;

notify pgrst, 'reload schema';
commit;
