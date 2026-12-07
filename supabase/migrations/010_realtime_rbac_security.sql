-- Additive: existing profiles, ownership and model policies are not changed.
-- Apply after Supabase Auth and Realtime have installed their schemas. Hosted
-- Supabase delegates policy DDL but owns realtime.messages and its baseline
-- grants. Require RLS and authenticated SELECT; do not ALTER the managed table.
-- Use private channels in the client and disable Realtime public channels in
-- the project settings. Realtime can cache join authorization; DB RPCs always
-- recheck access. Broadcasts only tell clients to refetch, never carry state.

begin;

create schema cadmium_private;
revoke all on schema cadmium_private from public, anon, authenticated, service_role;

-- Only elevated roles need rows. An active profile with no row is a member.
create table public.cadmium_roles (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  role text not null check (role in ('admin', 'team_leader'))
);
create index cadmium_roles_admins on public.cadmium_roles (user_id) where role = 'admin';

create table public.cadmium_rooms (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  name text not null check (pg_catalog.char_length(name) between 1 and 80),
  kind text not null check (kind in ('general', 'team'))
);
create unique index cadmium_one_general on public.cadmium_rooms (kind) where kind = 'general';
create unique index cadmium_room_names on public.cadmium_rooms (pg_catalog.lower(name));
insert into public.cadmium_rooms (name, kind) values ('General', 'general');

create table public.cadmium_room_members (
  room_id uuid not null references public.cadmium_rooms(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  primary key (room_id, user_id)
);
create index cadmium_room_members_user on public.cadmium_room_members (user_id, room_id);

-- This checks format, not cryptography. Only Next may write, after encrypting
-- with AES-GCM and binding the ciphertext to the room, author and message ID.
create function cadmium_private.valid_envelope(p_body text)
returns boolean language sql immutable strict set search_path = pg_catalog, pg_temp as $$
  select case when pg_catalog.octet_length(p_body) between 1 and 12000 then
    p_body collate pg_catalog."C" ~ '^v1[.][A-Za-z0-9_-]{1,32}[.][A-Za-z0-9_-]{16}[.][A-Za-z0-9_-]{21}[AQgw][.][A-Za-z0-9_-]{2,}$'
    and case pg_catalog.length(pg_catalog.split_part(p_body, '.', 5)) % 4
      when 0 then true
      when 2 then pg_catalog.right(p_body, 1) collate pg_catalog."C" ~ '^[AQgw]$'
      when 3 then pg_catalog.right(p_body, 1) collate pg_catalog."C" ~ '^[AEIMQUYcgkosw048]$'
      else false
    end
  else false end;
$$;

create table public.cadmium_messages (
  id uuid primary key,
  -- Keep cursor values exactly representable as JSON numbers in Next/browser JS.
  seq bigint generated always as identity (sequence name public.cadmium_message_seq maxvalue 9007199254740991),
  room_id uuid not null references public.cadmium_rooms(id) on delete cascade,
  author_id uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  deleted_at timestamptz,
  body text check (body is null or cadmium_private.valid_envelope(body)),
  check ((deleted_at is null) = (body is not null))
);
create unique index cadmium_messages_history on public.cadmium_messages (room_id, seq desc);
create index cadmium_messages_rate on public.cadmium_messages (author_id, created_at desc);

-- Typed metadata only, without cascading FKs so the audit survives deletion.
-- An absent actor_id identifies operator bootstrap/recovery (see below).
create table public.cadmium_audit_log (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  action text not null check (action in ('role_changed', 'room_created', 'membership_enabled', 'membership_disabled', 'message_removed')),
  actor_id uuid,
  subject_id uuid,
  room_id uuid,
  message_id uuid,
  previous_role text check (previous_role in ('admin', 'team_leader', 'member')),
  new_role text check (new_role in ('admin', 'team_leader', 'member'))
);

create function cadmium_private.audit_append_only()
returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  raise sqlstate 'PT403' using message = 'Audit records are append-only.';
end;
$$;
create trigger cadmium_audit_append_only before update or delete or truncate
  on public.cadmium_audit_log for each statement execute function cadmium_private.audit_append_only();

-- There are deliberately no direct-access policies on the new app tables, and
-- default grants are explicitly stripped, even for the API's service role.
alter table public.cadmium_roles enable row level security;
alter table public.cadmium_rooms enable row level security;
alter table public.cadmium_room_members enable row level security;
alter table public.cadmium_messages enable row level security;
alter table public.cadmium_audit_log enable row level security;
revoke all on table public.cadmium_roles, public.cadmium_rooms, public.cadmium_room_members,
  public.cadmium_messages, public.cadmium_audit_log from public, anon, authenticated, service_role;
revoke all on sequence public.cadmium_message_seq from public, anon, authenticated, service_role;

-- Internal helpers shared with owner-run notification functions/triggers.
create function public.cadmium_is_active(p_user uuid)
returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1 from public.profiles p join auth.users u on u.id = p.id
    where p.id = p_user and p.deletion_requested_at is null
      and u.confirmed_at is not null and u.is_anonymous is false and u.deleted_at is null
      and (u.banned_until is null or u.banned_until <= pg_catalog.statement_timestamp())
  );
$$;

create function public.cadmium_signal(p_topic text)
returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if p_topic collate pg_catalog."C" ~ '^cadmium:(user|room):[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    -- Some Realtime versions add a generated transport ID to the empty object.
    perform realtime.send('{}'::jsonb, 'changed', p_topic, true);
  end if;
exception when others then
  -- A missing partition/offline broadcaster must not abort authoritative writes.
  return;
end;
$$;
revoke all on function public.cadmium_is_active(uuid), public.cadmium_signal(text)
  from public, anon, authenticated, service_role;

create function cadmium_private.role_for(p_user uuid)
returns text language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce((select r.role from public.cadmium_roles r where r.user_id = p_user), 'member');
$$;

-- Trust the infrastructure-verified JWT, not signup claims or user metadata.
-- In addition to the JWT's AAL, require its own live, upgraded Auth session.
create function cadmium_private.session_aal2()
returns boolean language sql stable set search_path = pg_catalog, pg_temp as $$
  select exists (
    select 1 from auth.sessions s
    where auth.jwt() ->> 'aal' = 'aal2' and s.user_id = auth.uid()
      and s.id = case
        when (auth.jwt() ->> 'session_id') collate pg_catalog."C" ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        then (auth.jwt() ->> 'session_id')::uuid
      end
      and s.aal::text = 'aal2'
      and (s.not_after is null or s.not_after > pg_catalog.statement_timestamp())
  );
$$;

create function cadmium_private.require_admin()
returns uuid language plpgsql stable set search_path = pg_catalog, pg_temp as $$
declare
  v_actor uuid := auth.uid();
begin
  if not public.cadmium_is_active(v_actor) then
    raise sqlstate 'PT401' using message = 'Sign in with an active account.';
  end if;
  if cadmium_private.role_for(v_actor) <> 'admin' or not cadmium_private.session_aal2() then
    raise sqlstate 'PT403' using message = 'An administrator session verified with MFA is required.';
  end if;
  return v_actor;
end;
$$;

-- Callers first verify the active actor. NULL p_room lists all allowed rooms;
-- callers that require a specific room reject NULL before using this helper.
create function cadmium_private.allowed_rooms(p_actor uuid, p_aal2 boolean, p_room uuid)
returns table (id uuid, name text, kind text, can_moderate boolean)
language sql stable set search_path = pg_catalog, pg_temp as $$
  select r.id, r.name, r.kind,
    coalesce(a.role = 'admin' and p_aal2, false)
    or coalesce(a.role = 'team_leader' and r.kind = 'team' and m.user_id is not null, false)
  from public.cadmium_rooms r
  left join public.cadmium_roles a on a.user_id = p_actor
  left join public.cadmium_room_members m on m.room_id = r.id and m.user_id = p_actor
  where (p_room is null or r.id = p_room)
    and (r.kind = 'general' or (a.role = 'admin' and p_aal2) or m.user_id is not null);
$$;

create function cadmium_private.require_chat_room(p_actor uuid, p_room uuid, p_aal2 boolean)
returns boolean language plpgsql stable set search_path = pg_catalog, pg_temp as $$
declare
  v_moderate boolean;
begin
  if not public.cadmium_is_active(p_actor) then
    raise sqlstate 'PT401' using message = 'Sign in with an active account.';
  end if;
  if p_aal2 is null then
    raise sqlstate 'PT403' using message = 'Verified session assurance is required.';
  end if;
  if p_room is not null then
    select r.can_moderate into v_moderate from cadmium_private.allowed_rooms(p_actor, p_aal2, p_room) r;
  end if;
  if v_moderate is null then
    raise sqlstate 'PT404' using message = 'Room not found.';
  end if;
  return v_moderate;
end;
$$;

create function public.cadmium_access()
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_actor uuid := auth.uid();
  v_role text;
begin
  if not public.cadmium_is_active(v_actor) then
    raise sqlstate 'PT401' using message = 'Sign in with an active account.';
  end if;
  v_role := cadmium_private.role_for(v_actor);
  return pg_catalog.jsonb_build_object('role', v_role, 'adminReady', v_role = 'admin' and cadmium_private.session_aal2());
exception when sqlstate 'PT401' then raise;
  when others then raise sqlstate 'PT409' using message = 'Unable to check access.';
end;
$$;

create function public.cadmium_admin_members(p_query text, p_offset integer)
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_query text := pg_catalog.lower(pg_catalog.btrim(pg_catalog.left(coalesce(p_query, ''), 80)));
begin
  perform cadmium_private.require_admin();
  return (
    select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id', m.id, 'username', m.username, 'handle', m.handle, 'role', m.role
    ) order by m.sort_name, m.id), '[]'::jsonb)
    from (
      select p.id, p.username, p.handle, coalesce(r.role, 'member') as role,
        pg_catalog.lower(coalesce(p.handle, p.username)) as sort_name
      from public.profiles p left join public.cadmium_roles r on r.user_id = p.id
      where (v_query = '' or pg_catalog.strpos(pg_catalog.lower(p.handle), v_query) > 0
        or pg_catalog.strpos(pg_catalog.lower(p.username), v_query) > 0 or p.id::text = v_query)
        and public.cadmium_is_active(p.id)
      order by sort_name, p.id limit 24 offset greatest(0, least(coalesce(p_offset, 0), 10000))
    ) m
  );
exception when sqlstate 'PT401' or sqlstate 'PT403' then raise;
  when others then raise sqlstate 'PT409' using message = 'Unable to list members.';
end;
$$;

create function public.cadmium_set_role(p_user uuid, p_role text)
returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_actor uuid;
  v_old_role text;
begin
  perform cadmium_private.require_admin();
  -- Same mutex as operator bootstrap; shared by operations depending on roles.
  perform pg_catalog.pg_advisory_xact_lock(1667327085, 10);
  v_actor := cadmium_private.require_admin();
  if p_role is null or p_role not in ('admin', 'team_leader', 'member') then
    raise sqlstate 'PT409' using message = 'Invalid role.';
  end if;
  if not exists (select 1 from public.profiles p where p.id = p_user)
     or (p_role <> 'member' and not public.cadmium_is_active(p_user)) then
    raise sqlstate 'PT404' using message = 'Member not found.';
  end if;
  v_old_role := cadmium_private.role_for(p_user);
  if p_role = v_old_role then
    return '{"ok":true}'::jsonb;
  end if;
  if p_user = v_actor then
    raise sqlstate 'PT409' using message = 'You cannot change your own administrator role.';
  end if;
  if v_old_role = 'admin' and not exists (
    select 1 from public.cadmium_roles r
    where r.role = 'admin' and r.user_id <> p_user and public.cadmium_is_active(r.user_id)
  ) then
    raise sqlstate 'PT409' using message = 'At least one active administrator is required.';
  end if;

  if p_role = 'member' then
    delete from public.cadmium_roles where user_id = p_user;
  else
    insert into public.cadmium_roles (user_id, role) values (p_user, p_role)
    on conflict (user_id) do update set role = excluded.role;
  end if;
  insert into public.cadmium_audit_log (action, actor_id, subject_id, previous_role, new_role)
  values ('role_changed', v_actor, p_user, v_old_role, p_role);
  perform public.cadmium_signal('cadmium:user:' || p_user::text);
  return '{"ok":true}'::jsonb;
exception when sqlstate 'PT401' or sqlstate 'PT403' or sqlstate 'PT404' or sqlstate 'PT409' then raise;
  when others then raise sqlstate 'PT409' using message = 'Unable to change the member role.';
end;
$$;

create function public.cadmium_admin_room(p_name text)
returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_actor uuid;
  v_id uuid;
  v_name text := pg_catalog.btrim(p_name);
begin
  perform cadmium_private.require_admin();
  perform pg_catalog.pg_advisory_xact_lock_shared(1667327085, 10);
  v_actor := cadmium_private.require_admin();
  if v_name is null or pg_catalog.char_length(v_name) not between 1 and 80 or v_name ~ '[[:cntrl:]]' then
    raise sqlstate 'PT409' using message = 'Enter a room name between 1 and 80 characters.';
  end if;
  insert into public.cadmium_rooms (name, kind) values (v_name, 'team')
  on conflict do nothing returning id into v_id;
  if v_id is null then
    raise sqlstate 'PT409' using message = 'That room name is unavailable.';
  end if;
  insert into public.cadmium_audit_log (action, actor_id, room_id) values ('room_created', v_actor, v_id);
  perform public.cadmium_signal('cadmium:user:' || v_actor::text);
  perform public.cadmium_signal('cadmium:room:' || v_id::text);
  return pg_catalog.jsonb_build_object('id', v_id, 'name', v_name, 'kind', 'team');
exception when sqlstate 'PT401' or sqlstate 'PT403' or sqlstate 'PT409' then raise;
  when others then raise sqlstate 'PT409' using message = 'Unable to create the room.';
end;
$$;

create function public.cadmium_admin_membership(p_room uuid, p_user uuid, p_enabled boolean)
returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_actor uuid;
  v_kind text;
begin
  perform cadmium_private.require_admin();
  perform pg_catalog.pg_advisory_xact_lock_shared(1667327085, 10);
  v_actor := cadmium_private.require_admin();
  if p_enabled is null then
    raise sqlstate 'PT409' using message = 'Membership status is required.';
  end if;
  -- Serialize roster changes with writes to this room.
  select r.kind into v_kind from public.cadmium_rooms r where r.id = p_room for no key update;
  if v_kind is null then
    raise sqlstate 'PT404' using message = 'Room not found.';
  elsif v_kind <> 'team' then
    raise sqlstate 'PT409' using message = 'General room access is automatic.';
  end if;
  if not exists (select 1 from public.profiles p where p.id = p_user)
     or (p_enabled and not public.cadmium_is_active(p_user)) then
    raise sqlstate 'PT404' using message = 'Member not found.';
  end if;

  if p_enabled then
    insert into public.cadmium_room_members (room_id, user_id) values (p_room, p_user) on conflict do nothing;
  else
    delete from public.cadmium_room_members where room_id = p_room and user_id = p_user;
  end if;
  if found then
    insert into public.cadmium_audit_log (action, actor_id, subject_id, room_id)
    values (case when p_enabled then 'membership_enabled' else 'membership_disabled' end, v_actor, p_user, p_room);
    perform public.cadmium_signal('cadmium:user:' || p_user::text);
    perform public.cadmium_signal('cadmium:room:' || p_room::text);
  end if;
  return '{"ok":true}'::jsonb;
exception when sqlstate 'PT401' or sqlstate 'PT403' or sqlstate 'PT404' or sqlstate 'PT409' then raise;
  when others then raise sqlstate 'PT409' using message = 'Unable to change room membership.';
end;
$$;

create function public.cadmium_rooms()
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_actor uuid := auth.uid();
begin
  if not public.cadmium_is_active(v_actor) then
    raise sqlstate 'PT401' using message = 'Sign in with an active account.';
  end if;
  return (
    select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id', r.id, 'name', r.name, 'kind', r.kind, 'canModerate', r.can_moderate
    ) order by r.kind, pg_catalog.lower(r.name), r.id), '[]'::jsonb)
    from cadmium_private.allowed_rooms(v_actor, cadmium_private.session_aal2(), null) r
  );
exception when sqlstate 'PT401' then raise;
  when others then raise sqlstate 'PT409' using message = 'Unable to list rooms.';
end;
$$;

-- SERVICE ROLE ONLY: Next must resolve p_actor using Auth getUser and derive
-- p_aal2 from verified Supabase session assurance, never from request JSON.
-- Named RPC args are unchanged. PostgreSQL requires p_aal2 before the defaulted
-- p_before in history; there is no overload without the assurance argument.
create function public.cadmium_chat_history(p_actor uuid, p_room uuid, p_aal2 boolean, p_before bigint default null)
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform cadmium_private.require_chat_room(p_actor, p_room, p_aal2);
  if p_before <= 0 or p_before > 9007199254740991 then
    raise sqlstate 'PT409' using message = 'Invalid history cursor.';
  end if;
  return (
    select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id', h.id, 'seq', h.seq, 'authorId', h.author_id, 'authorName', h.username,
      'createdAt', h.created_at, 'deleted', h.deleted_at is not null, 'body', h.body
    ) order by h.seq desc), '[]'::jsonb)
    from (
      select m.id, m.seq, m.author_id, p.username, m.created_at, m.deleted_at, m.body
      from public.cadmium_messages m join public.profiles p on p.id = m.author_id
      where m.room_id = p_room and m.seq < coalesce(p_before, 9007199254740992)
        and not exists (
          select 1 from public.blocks b where (b.blocker_id, b.blocked_id) in (
            (p_actor, m.author_id), (m.author_id, p_actor)
          )
        )
      order by m.seq desc limit 41
    ) h
  );
exception when sqlstate 'PT401' or sqlstate 'PT403' or sqlstate 'PT404' or sqlstate 'PT409' then raise;
  when others then raise sqlstate 'PT409' using message = 'Unable to read room history.';
end;
$$;

create function public.cadmium_chat_send(p_actor uuid, p_room uuid, p_id uuid, p_body text, p_aal2 boolean)
returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_author uuid;
  v_room uuid;
  v_id uuid;
  v_time timestamptz;
  v_short bigint;
  v_minute bigint;
begin
  if p_actor is null then
    raise sqlstate 'PT401' using message = 'Sign in with an active account.';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cadmium:chat:actor:' || p_actor::text, 0));
  perform pg_catalog.pg_advisory_xact_lock_shared(1667327085, 10);
  -- Allocate seq while holding this lock so a lower cursor cannot commit late
  -- behind a higher cursor in the same room. Recheck access after waiting.
  perform 1 from public.cadmium_rooms r where r.id = p_room for no key update;
  perform cadmium_private.require_chat_room(p_actor, p_room, p_aal2);
  if p_id is null or cadmium_private.valid_envelope(p_body) is not true then
    raise sqlstate 'PT409' using message = 'Invalid encrypted message.';
  end if;

  select m.author_id, m.room_id into v_author, v_room from public.cadmium_messages m where m.id = p_id;
  if found then
    if v_author = p_actor and v_room = p_room then
      return pg_catalog.jsonb_build_object('id', p_id);
    end if;
    raise sqlstate 'PT409' using message = 'Message ID is unavailable.';
  end if;

  v_time := pg_catalog.clock_timestamp();
  select count(*) filter (where m.created_at > v_time - interval '10 seconds'), count(*)
    into v_short, v_minute from public.cadmium_messages m
  where m.author_id = p_actor and m.created_at > v_time - interval '1 minute';
  if v_short >= 8 or v_minute >= 60 then
    raise sqlstate 'PT429' using message = 'You are sending messages too quickly.';
  end if;
  insert into public.cadmium_messages (id, room_id, author_id, created_at, body)
  values (p_id, p_room, p_actor, v_time, p_body) on conflict (id) do nothing returning id into v_id;
  if v_id is null then
    -- Same-author retries serialize under the actor lock. A conflict at insert
    -- can only be a concurrent use of the ID outside that actor/room pair.
    raise sqlstate 'PT409' using message = 'Message ID is unavailable.';
  end if;
  perform public.cadmium_signal('cadmium:room:' || p_room::text);
  return pg_catalog.jsonb_build_object('id', v_id);
exception when sqlstate 'PT401' or sqlstate 'PT403' or sqlstate 'PT404' or sqlstate 'PT409' or sqlstate 'PT429' then raise;
  when others then raise sqlstate 'PT409' using message = 'Unable to send the message.';
end;
$$;

create function public.cadmium_chat_remove(p_actor uuid, p_room uuid, p_id uuid, p_aal2 boolean)
returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_moderate boolean;
  v_author uuid;
begin
  perform pg_catalog.pg_advisory_xact_lock_shared(1667327085, 10);
  perform 1 from public.cadmium_rooms r where r.id = p_room for no key update;
  v_moderate := cadmium_private.require_chat_room(p_actor, p_room, p_aal2);
  select m.author_id into v_author from public.cadmium_messages m where m.id = p_id and m.room_id = p_room;
  if not found then
    raise sqlstate 'PT404' using message = 'Message not found.';
  end if;
  if v_author <> p_actor and not v_moderate then
    raise sqlstate 'PT403' using message = 'You cannot remove this message.';
  end if;
  update public.cadmium_messages set deleted_at = pg_catalog.clock_timestamp(), body = null
    where id = p_id and room_id = p_room and deleted_at is null;
  if found then
    insert into public.cadmium_audit_log (action, actor_id, subject_id, room_id, message_id)
    values ('message_removed', p_actor, v_author, p_room, p_id);
    perform public.cadmium_signal('cadmium:room:' || p_room::text);
  end if;
  return '{"ok":true}'::jsonb;
exception when sqlstate 'PT401' or sqlstate 'PT403' or sqlstate 'PT404' then raise;
  when others then raise sqlstate 'PT409' using message = 'Unable to remove the message.';
end;
$$;

-- Realtime evaluates SELECT against a probe row with the topic and extension;
-- it does not set the probe's `private` flag. Outbound sends set private=true.
create function cadmium_private.can_receive_topic(p_topic text)
returns boolean language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_actor uuid := auth.uid();
  v_room uuid;
begin
  if not public.cadmium_is_active(v_actor) then
    return false;
  end if;
  if p_topic = 'cadmium:user:' || v_actor::text then
    return true;
  end if;
  if p_topic is null or p_topic collate pg_catalog."C" !~ '^cadmium:room:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    return false;
  end if;
  v_room := pg_catalog.substr(p_topic, 14)::uuid;
  return exists (select 1 from cadmium_private.allowed_rooms(v_actor, cadmium_private.session_aal2(), v_room));
end;
$$;

revoke all on all functions in schema cadmium_private from public, anon, authenticated, service_role;
grant usage on schema cadmium_private to authenticated;
grant execute on function cadmium_private.can_receive_topic(text) to authenticated;

revoke all on function public.cadmium_access(), public.cadmium_rooms(), public.cadmium_admin_members(text, integer),
  public.cadmium_set_role(uuid, text), public.cadmium_admin_room(text), public.cadmium_admin_membership(uuid, uuid, boolean),
  public.cadmium_chat_history(uuid, uuid, boolean, bigint), public.cadmium_chat_send(uuid, uuid, uuid, text, boolean),
  public.cadmium_chat_remove(uuid, uuid, uuid, boolean) from public, anon, authenticated, service_role;
grant execute on function public.cadmium_access(), public.cadmium_rooms(), public.cadmium_admin_members(text, integer),
  public.cadmium_set_role(uuid, text), public.cadmium_admin_room(text), public.cadmium_admin_membership(uuid, uuid, boolean) to authenticated;
grant execute on function public.cadmium_chat_history(uuid, uuid, boolean, bigint), public.cadmium_chat_send(uuid, uuid, uuid, text, boolean),
  public.cadmium_chat_remove(uuid, uuid, uuid, boolean) to service_role;

do $$
begin
  if not exists (select 1 from pg_catalog.pg_class
      where oid = pg_catalog.to_regclass('realtime.messages') and relrowsecurity)
    or not coalesce(pg_catalog.has_table_privilege('authenticated', pg_catalog.to_regclass('realtime.messages'), 'SELECT'), false) then
    raise exception 'Install the Supabase Realtime schema with RLS enabled and its standard authenticated SELECT grant first.';
  end if;
end;
$$;
create policy cadmium_receive on realtime.messages for select to authenticated
  using (extension = 'broadcast' and topic = (select realtime.topic())
    and (select cadmium_private.can_receive_topic(realtime.topic())));
-- Restrictive policies stop a permissive policy for another feature from
-- accidentally opening Cadmium's namespace. None of these authorize sends.
create policy cadmium_receive_scope on realtime.messages as restrictive for select to authenticated
  using (topic not like 'cadmium:%' or (extension = 'broadcast' and topic = (select realtime.topic())
    and (select cadmium_private.can_receive_topic(realtime.topic()))));
create policy cadmium_anon_scope on realtime.messages as restrictive for all to anon
  using (topic not like 'cadmium:%') with check (topic not like 'cadmium:%');
create policy cadmium_no_browser_insert on realtime.messages as restrictive for insert to authenticated
  with check (topic not like 'cadmium:%');
create policy cadmium_no_browser_update on realtime.messages as restrictive for update to authenticated
  using (topic not like 'cadmium:%') with check (topic not like 'cadmium:%');
create policy cadmium_no_browser_delete on realtime.messages as restrictive for delete to authenticated
  using (topic not like 'cadmium:%');

notify pgrst, 'reload schema';
commit;

-- FIRST ADMIN / RECOVERY: run the following separately in the Supabase SQL
-- editor as the migration owner. Verify the exact auth.users UUID out of band
-- and have that user enroll/verify MFA first. Never use signup metadata or
-- promote by username/email. The script refuses if an active admin exists;
-- subsequent grants go through cadmium_set_role from an AAL2 admin session.
-- Keep a second MFA-enabled admin in case the first account is disabled or
-- deleted through Supabase or the existing account-deletion flow.
--
-- begin;
-- select pg_catalog.pg_advisory_xact_lock(1667327085, 10);
-- do $bootstrap$
-- declare
--   v_user uuid := '<VERIFIED_AUTH_USER_UUID>';
--   v_old_role text;
-- begin
--   if not public.cadmium_is_active(v_user) or not exists (
--     select 1 from auth.mfa_factors f where f.user_id = v_user and f.status::text = 'verified'
--   ) then
--     raise exception 'Choose a verified, active account with enrolled MFA.';
--   end if;
--   if exists (select 1 from public.cadmium_roles r where r.role = 'admin' and public.cadmium_is_active(r.user_id)) then
--     raise exception 'An active administrator already exists.';
--   end if;
--   v_old_role := cadmium_private.role_for(v_user);
--   insert into public.cadmium_roles (user_id, role) values (v_user, 'admin')
--   on conflict (user_id) do update set role = excluded.role;
--   insert into public.cadmium_audit_log (action, subject_id, previous_role, new_role)
--   values ('role_changed', v_user, v_old_role, 'admin');
--   perform public.cadmium_signal('cadmium:user:' || v_user::text);
-- end;
-- $bootstrap$;
-- commit;
