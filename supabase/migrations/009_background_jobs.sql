-- Additive job state machine. Apply after 001-008; never put file bytes or credentials here.
-- PostgreSQL owns truth; RabbitMQ delivery is at least once, not an exactly-once commit.
begin;

-- Target UUIDs are snapshots, not foreign keys: originals reserve a not-yet-created model,
-- and deleting a model/revision/reservation must not erase a user's job history.
create table public.background_jobs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles(id) on delete cascade,
  kind text not null check (kind in ('model', 'download')),
  status text not null default 'queued'
    check (status in ('queued', 'running', 'retrying', 'succeeded', 'failed', 'cancelled', 'expired')),
  stage text not null default 'queued'
    check (stage in ('queued', 'validating', 'converting', 'thumbnail', 'packaging', 'publishing',
                     'ready', 'retrying', 'failed', 'cancelled', 'expired')),
  attempts integer not null default 0,
  max_attempts integer not null default 3 check (max_attempts between 1 and 3),
  lease_token uuid,
  lease_expires_at timestamptz,
  available_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  expires_at timestamptz,
  model_id uuid not null,
  version_id uuid,
  reservation_id uuid,
  request_key uuid not null,
  input jsonb not null check (jsonb_typeof(input) = 'object' and pg_column_size(input) <= 65536),
  result jsonb check (result is null or jsonb_typeof(result) = 'object'),
  error_code text check (error_code in ('invalid_file', 'conversion_failed', 'resource_limit',
    'dependency_unavailable', 'permission_revoked', 'revision_conflict', 'quota_exceeded',
    'internal_error', 'queue_expired')),
  unique (owner_id, request_key),
  check (attempts between 0 and max_attempts),
  check ((kind = 'model' and reservation_id is not null and expires_at is null)
      or (kind = 'download' and reservation_id is null and version_id is not null and expires_at is not null)),
  check ((status = 'running' and lease_token is not null and lease_expires_at is not null)
      or (status <> 'running' and lease_expires_at is null)),
  check ((status in ('queued', 'running', 'retrying') and completed_at is null)
      or (status in ('succeeded', 'failed', 'cancelled', 'expired') and completed_at is not null)),
  check ((status = 'running' and stage in ('validating', 'converting', 'thumbnail', 'packaging', 'publishing'))
      or (status = 'succeeded' and stage = 'ready') or (status = stage))
);
create unique index background_jobs_one_model_reservation on public.background_jobs(reservation_id)
  where kind = 'model';
create index background_jobs_owner_created on public.background_jobs(owner_id, created_at desc, id);
create index background_jobs_owner_unfinished on public.background_jobs(owner_id)
  where status in ('queued', 'running', 'retrying');
create index background_jobs_unfinished_age on public.background_jobs(created_at, id)
  where status in ('queued', 'running', 'retrying');
create index background_jobs_dispatch on public.background_jobs(available_at, id)
  where status in ('queued', 'retrying');
create index background_jobs_running_lease on public.background_jobs(lease_expires_at, id) where status = 'running';
create index background_jobs_download_expiry on public.background_jobs(expires_at, id)
  where kind = 'download' and status = 'succeeded';

-- A reservation can be retried with another request key. Bind that alias too, so
-- reusing it later for a different payload cannot silently create a second job.
create table public.background_job_requests (
  owner_id uuid not null references public.profiles(id) on delete cascade,
  request_key uuid not null,
  job_id uuid not null references public.background_jobs(id) on delete cascade,
  created_at timestamptz not null default clock_timestamp(),
  primary key (owner_id, request_key)
);
create index background_job_requests_owner_time on public.background_job_requests(owner_id, created_at);
create index background_job_requests_job on public.background_job_requests(job_id);

create table public.job_outbox (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.background_jobs(id) on delete cascade,
  event text not null check (event in ('execute', 'notify')),
  generation integer not null default 0 check (generation between 0 and 3),
  available_at timestamptz not null default now(),
  lease_token uuid,
  lease_expires_at timestamptz,
  published_at timestamptz,
  attempts integer not null default 0 check (attempts >= 0),
  unique (job_id, event, generation),
  check ((lease_token is null) = (lease_expires_at is null))
);
create index job_outbox_due on public.job_outbox(available_at, id) where published_at is null;

create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles(id) on delete cascade,
  job_id uuid not null unique references public.background_jobs(id) on delete cascade,
  kind text not null check (kind in ('model', 'download')),
  message text not null check (length(message) between 1 and 200),
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index notifications_owner_created on public.notifications(owner_id, created_at desc, id);

-- Keep pending inventory after account/job deletion. owner_id is a historical UUID;
-- job_id becomes NULL. Existing account/model maintenance owns retained-file deletion.
create table public.job_artifacts (
  id uuid primary key default gen_random_uuid(),
  job_id uuid references public.background_jobs(id) on delete set null,
  owner_id uuid not null,
  path text not null unique check (length(path) <= 512 and path like owner_id::text || '/%'),
  lease_token uuid not null,
  state text not null default 'pending' check (state in ('pending', 'retained', 'deleting', 'deleted')),
  expires_at timestamptz not null,
  cleanup_expires_at timestamptz,
  created_at timestamptz not null default now(),
  check ((state = 'deleting') = (cleanup_expires_at is not null))
);
create index job_artifacts_job on public.job_artifacts(job_id);
create index job_artifacts_cleanup on public.job_artifacts(expires_at, id) where state in ('pending', 'deleting');

alter table public.background_jobs enable row level security;
alter table public.background_job_requests enable row level security;
alter table public.job_outbox enable row level security;
alter table public.notifications enable row level security;
alter table public.job_artifacts enable row level security;
revoke all on public.background_jobs, public.background_job_requests, public.job_outbox, public.notifications, public.job_artifacts
  from public, anon, authenticated;
grant all on public.background_jobs, public.background_job_requests, public.job_outbox, public.notifications, public.job_artifacts to service_role;
create policy "Own background job projection" on public.background_jobs for select to authenticated
  using (owner_id = auth.uid());
create policy "Own job notifications" on public.notifications for select to authenticated
  using (owner_id = auth.uid());
grant select (id, owner_id, kind, status, stage, attempts, max_attempts, available_at, created_at,
  updated_at, completed_at, expires_at, model_id, version_id, reservation_id, request_key, error_code)
  on public.background_jobs to authenticated;
grant select on public.notifications to authenticated;
create policy "Service jobs" on public.background_jobs to service_role using (true) with check (true);
create policy "Service job requests" on public.background_job_requests to service_role using (true) with check (true);
create policy "Service outbox" on public.job_outbox to service_role using (true) with check (true);
create policy "Service notifications" on public.notifications to service_role using (true) with check (true);
create policy "Service artifacts" on public.job_artifacts to service_role using (true) with check (true);

-- Reservation row locks serialize enqueue against manifest mutation. Once enqueued,
-- even an accidental service PATCH cannot change the originals/revision under a job.
create function public.guard_background_job_reservation() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  if (new.id, new.user_id, new.request_payload) is distinct from (old.id, old.user_id, old.request_payload)
     and exists (select 1 from public.background_jobs where reservation_id = old.id and kind = 'model') then
    raise exception using errcode = 'P0001', message = 'idempotency_conflict';
  end if;
  return new;
end;
$$;
create trigger background_job_reservation_snapshot before update of id, user_id, request_payload
  on public.upload_reservations for each row execute function public.guard_background_job_reservation();

create function public.enqueue_model_job(p_reservation uuid, p_request_key uuid, p_details jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  v_owner uuid := auth.uid();
  v_now timestamptz;
  r public.upload_reservations;
  j public.background_jobs;
  v_details jsonb;
  v_manifest jsonb;
  v_revision jsonb;
  v_source jsonb;
  v_axis jsonb;
  v_vector text;
  v_index bigint;
  v_total bigint := 0;
  v_model uuid;
  v_prefix text;
begin
  perform 1 from public.profiles where id = v_owner and deletion_requested_at is null for share;
  if not found then raise exception using errcode = 'P0001', message = 'permission_revoked'; end if;
  if p_reservation is null or p_request_key is null or jsonb_typeof(p_details) is distinct from 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_request';
  end if;
  if pg_column_size(p_details) > 16384 or p_details - array['title','description','tags','visibility'] <> '{}'::jsonb
     or jsonb_typeof(p_details->'title') is distinct from 'string'
     or length(btrim(p_details->>'title')) not between 1 and 140
     or jsonb_typeof(coalesce(p_details->'description', '""'::jsonb)) <> 'string'
     or length(coalesce(p_details->>'description', '')) > 5000
     or jsonb_typeof(coalesce(p_details->'tags', '[]'::jsonb)) <> 'array'
     or coalesce(p_details->>'visibility', 'private') not in ('private', 'unlisted', 'public') then
    raise exception using errcode = 'P0001', message = 'invalid_request';
  end if;
  v_details := jsonb_build_object('title', btrim(p_details->>'title'),
    'description', coalesce(p_details->>'description', ''), 'tags', coalesce(p_details->'tags', '[]'::jsonb),
    'visibility', coalesce(p_details->>'visibility', 'private'));
  if jsonb_array_length(v_details->'tags') > 12 or exists (
    select 1 from jsonb_array_elements(v_details->'tags') t
    where jsonb_typeof(t) <> 'string' or length(t #>> '{}') not between 1 and 40
  ) then raise exception using errcode = 'P0001', message = 'invalid_request'; end if;

  -- One owner lock covers BOTH enqueue RPCs; quota checking and insertion cannot race.
  perform pg_advisory_xact_lock(hashtextextended('background_jobs:' || v_owner::text, 0));
  select b.* into j from public.background_jobs b join public.background_job_requests k on k.job_id = b.id
    where k.owner_id = v_owner and k.request_key = p_request_key;
  if found then
    if j.kind <> 'model' or j.reservation_id <> p_reservation or j.input->'details' <> v_details then
      raise exception using errcode = 'P0001', message = 'idempotency_conflict';
    end if;
    return to_jsonb(j);
  end if;
  select * into j from public.background_jobs where owner_id = v_owner and reservation_id = p_reservation and kind = 'model';
  if found then
    if j.input->'details' <> v_details then
      raise exception using errcode = 'P0001', message = 'idempotency_conflict';
    end if;
    if (select count(*) from public.background_job_requests
        where owner_id = v_owner and created_at > clock_timestamp() - interval '1 hour') >= 20 then
      raise exception using errcode = 'P0001', message = 'quota_exceeded';
    end if;
    insert into public.background_job_requests(owner_id, request_key, job_id) values (v_owner, p_request_key, j.id);
    return to_jsonb(j);
  end if;
  select * into r from public.upload_reservations where id = p_reservation and user_id = v_owner for update;
  v_now := clock_timestamp();
  if not found or r.finalized or r.created_at <= v_now - interval '24 hours' then
    raise exception using errcode = 'P0001', message = 'reservation_unavailable';
  end if;
  v_manifest := r.request_payload;
  if jsonb_typeof(v_manifest) is distinct from 'object' or v_manifest->>'kind' is distinct from 'model'
     or v_manifest->>'processing' is distinct from 'server'
     or jsonb_typeof(v_manifest->'sources') is distinct from 'array' then
    raise exception using errcode = 'P0001', message = 'invalid_file';
  end if;
  if pg_column_size(v_manifest) > 49152 or jsonb_array_length(v_manifest->'sources') not between 1 and 32 then
    raise exception using errcode = 'P0001', message = 'invalid_file';
  end if;
  v_prefix := v_owner::text || '/' || r.id::text || '/sources/';
  for v_source, v_index in select value, ordinality from jsonb_array_elements(v_manifest->'sources') with ordinality loop
    if jsonb_typeof(v_source) <> 'object' then
      raise exception using errcode = 'P0001', message = 'invalid_file';
    end if;
    if v_source - array['name','size','unit','format','translation','rotation','path'] <> '{}'::jsonb
       or jsonb_typeof(v_source->'name') is distinct from 'string'
       or length(v_source->>'name') not between 1 and 180 or v_source->>'name' ~ '[[:cntrl:]/\\]'
       or coalesce(v_source->>'format', '') not in ('STEP', 'STP')
       or upper(regexp_replace(v_source->>'name', '^.*\.', '')) is distinct from v_source->>'format'
       or coalesce(v_source->>'unit', '') not in ('mm', 'm', 'in')
       or v_source->>'path' is distinct from v_prefix || (v_index - 1)::text || '.' || lower(v_source->>'format')
       or jsonb_typeof(v_source->'size') is distinct from 'number'
       or coalesce(v_source->>'size', '') !~ '^[0-9]+$' then
      raise exception using errcode = 'P0001', message = 'invalid_file';
    end if;
    if (v_source->>'size')::numeric not between 1 and 104857600 then
      raise exception using errcode = 'P0001', message = 'invalid_file';
    end if;
    v_total := v_total + (v_source->>'size')::bigint;
    foreach v_vector in array array['translation', 'rotation'] loop
      if jsonb_typeof(v_source->v_vector) is distinct from 'array' then
        raise exception using errcode = 'P0001', message = 'invalid_file';
      end if;
      if jsonb_array_length(v_source->v_vector) <> 3 then
        raise exception using errcode = 'P0001', message = 'invalid_file';
      end if;
      for v_axis in select value from jsonb_array_elements(v_source->v_vector) loop
        if jsonb_typeof(v_axis) <> 'number' then
          raise exception using errcode = 'P0001', message = 'invalid_file';
        end if;
        if abs((v_axis #>> '{}')::numeric) > (case when v_vector = 'translation' then 1000000 else 36000 end) then
          raise exception using errcode = 'P0001', message = 'invalid_file';
        end if;
      end loop;
    end loop;
  end loop;
  if v_total > 104857600 then raise exception using errcode = 'P0001', message = 'invalid_file'; end if;
  v_revision := coalesce(v_manifest->'revision', 'null'::jsonb);
  v_model := r.id;
  if v_revision <> 'null'::jsonb then
    if jsonb_typeof(v_revision) <> 'object' then
      raise exception using errcode = 'P0001', message = 'invalid_request';
    end if;
    if v_revision - array['modelId','expected','label','notes'] <> '{}'::jsonb
       or coalesce(v_revision->>'modelId', '') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
       or jsonb_typeof(v_revision->'expected') is distinct from 'number'
       or coalesce(v_revision->>'expected', '') !~ '^[0-9]+$'
       or jsonb_typeof(v_revision->'label') is distinct from 'string' or length(v_revision->>'label') not between 1 and 80
       or jsonb_typeof(v_revision->'notes') is distinct from 'string' or length(v_revision->>'notes') > 2000 then
      raise exception using errcode = 'P0001', message = 'invalid_request';
    end if;
    if (v_revision->>'expected')::numeric not between 1 and 2147483647 then
      raise exception using errcode = 'P0001', message = 'invalid_request';
    end if;
    v_model := (v_revision->>'modelId')::uuid;
    if not exists (select 1 from public.models where id = v_model and owner_id = v_owner) then
      raise exception using errcode = 'P0001', message = 'permission_revoked';
    end if;
    if not exists (select 1 from public.models where id = v_model and version_number = (v_revision->>'expected')::integer) then
      raise exception using errcode = 'P0001', message = 'revision_conflict';
    end if;
  end if;
  if (select count(*) from public.background_jobs where owner_id = v_owner and status in ('queued','running','retrying')) >= 4
     or (select count(*) from public.background_job_requests where owner_id = v_owner and created_at > v_now - interval '1 hour') >= 20 then
    raise exception using errcode = 'P0001', message = 'quota_exceeded';
  end if;
  insert into public.background_jobs(owner_id, kind, model_id, reservation_id, request_key, input)
  values (v_owner, 'model', v_model, r.id, p_request_key,
    jsonb_build_object('sources', v_manifest->'sources', 'revision', v_revision, 'details', v_details)) returning * into j;
  insert into public.background_job_requests(owner_id, request_key, job_id) values (v_owner, p_request_key, j.id);
  insert into public.job_outbox(job_id, event, generation) values (j.id, 'execute', 0);
  return to_jsonb(j);
end;
$$;

create function public.enqueue_download_job(p_model uuid, p_version uuid, p_format text, p_request_key uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  v_owner uuid := auth.uid();
  v_now timestamptz;
  v_version uuid;
  j public.background_jobs;
begin
  perform 1 from public.profiles where id = v_owner and deletion_requested_at is null for share;
  if not found then raise exception using errcode = 'P0001', message = 'permission_revoked'; end if;
  if p_model is null or p_request_key is null or p_format is null or p_format not in ('glb', 'original') then
    raise exception using errcode = 'P0001', message = 'invalid_request';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('background_jobs:' || v_owner::text, 0));
  select b.* into j from public.background_jobs b join public.background_job_requests k on k.job_id = b.id
    where k.owner_id = v_owner and k.request_key = p_request_key;
  if found then
    if j.kind <> 'download' or j.model_id <> p_model or j.input->>'format' <> p_format
       or (p_version is not null and j.version_id <> p_version) then
      raise exception using errcode = 'P0001', message = 'idempotency_conflict';
    end if;
    if not public.can_view_model(p_model) then raise exception using errcode = 'P0001', message = 'permission_revoked'; end if;
    return to_jsonb(j);
  end if;
  if not public.can_view_model(p_model) then raise exception using errcode = 'P0001', message = 'permission_revoked'; end if;
  -- The join pins current number and version ID in one statement snapshot.
  select v.id into v_version from public.model_versions v join public.models m on m.id = v.model_id
  where m.id = p_model and ((p_version is null and v.number = m.version_number) or v.id = p_version);
  if not found then raise exception using errcode = 'P0001', message = 'permission_revoked'; end if;
  v_now := clock_timestamp();
  if (select count(*) from public.background_jobs where owner_id = v_owner and status in ('queued','running','retrying')) >= 4
     or (select count(*) from public.background_job_requests where owner_id = v_owner and created_at > v_now - interval '1 hour') >= 20 then
    raise exception using errcode = 'P0001', message = 'quota_exceeded';
  end if;
  insert into public.background_jobs(owner_id, kind, model_id, version_id, request_key, input, expires_at)
  values (v_owner, 'download', p_model, v_version, p_request_key, jsonb_build_object('format', p_format),
    v_now + interval '24 hours') returning * into j;
  insert into public.background_job_requests(owner_id, request_key, job_id) values (v_owner, p_request_key, j.id);
  insert into public.job_outbox(job_id, event, generation) values (j.id, 'execute', 0);
  return to_jsonb(j);
end;
$$;

create function public.claim_background_job(p_job uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare j public.background_jobs; v_now timestamptz;
begin
  select * into j from public.background_jobs where id = p_job for update;
  v_now := clock_timestamp();
  if not found or j.status not in ('queued', 'retrying') or j.available_at > v_now
     or j.created_at <= v_now - interval '24 hours' or j.attempts >= j.max_attempts
     or not exists (select 1 from public.profiles where id = j.owner_id and deletion_requested_at is null) then return null; end if;
  update public.background_jobs set status = 'running', stage = 'validating', attempts = attempts + 1,
    lease_token = gen_random_uuid(), lease_expires_at = v_now + interval '15 minutes', updated_at = v_now, error_code = null
  where id = j.id returning * into j;
  return to_jsonb(j);
end;
$$;

create function public.advance_background_job(p_job uuid, p_lease uuid, p_stage text) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare j public.background_jobs; v_stages text[]; v_now timestamptz;
begin
  select * into j from public.background_jobs where id = p_job for update;
  v_now := clock_timestamp();
  if not found or j.status <> 'running' or j.lease_token is distinct from p_lease
     or j.lease_expires_at <= v_now or j.created_at <= v_now - interval '24 hours' then return false; end if;
  v_stages := case when j.kind = 'model' then array['validating','converting','thumbnail','publishing']
                  else array['validating','packaging','publishing'] end;
  if p_stage is null or not p_stage = any(v_stages)
     or array_position(v_stages, p_stage) < array_position(v_stages, j.stage) then return false; end if;
  update public.background_jobs set stage = p_stage, updated_at = v_now where id = j.id;
  return true;
end;
$$;

create function public.register_job_artifact(p_job uuid, p_lease uuid, p_path text) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare j public.background_jobs; v_prefix text; v_now timestamptz;
begin
  select * into j from public.background_jobs where id = p_job for update;
  v_now := clock_timestamp();
  if not found or j.status <> 'running' or j.lease_token is distinct from p_lease or p_path is null
     or j.lease_expires_at <= v_now or j.created_at <= v_now - interval '24 hours' then return false; end if;
  if j.kind = 'model' then
    v_prefix := j.owner_id::text || '/' || j.reservation_id::text || '/attempts/' || p_lease::text || '/';
    if p_path not in (v_prefix || 'model.glb', v_prefix || 'thumbnail.png') then return false; end if;
  else
    if j.input->>'format' <> 'original' or p_path <> j.owner_id::text || '/jobs/' || j.id::text || '/' || p_lease::text || '/export.zip' then
      return false;
    end if;
  end if;
  insert into public.job_artifacts(job_id, owner_id, path, lease_token, expires_at)
    values (j.id, j.owner_id, p_path, p_lease, v_now + interval '24 hours') on conflict (path) do nothing;
  -- Registration is idempotent but never resurrects deleting/deleted inventory.
  return exists (select 1 from public.job_artifacts where path = p_path and job_id = j.id and owner_id = j.owner_id
    and lease_token = p_lease and state = 'pending' and expires_at > v_now);
end;
$$;

create function public.finish_model_job(p_job uuid, p_lease uuid, p_payload jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  j public.background_jobs;
  m public.models;
  r public.upload_reservations;
  v_now timestamptz;
  v_prefix text;
  v_payload jsonb;
  v_revision jsonb;
  v_version uuid;
  v_axis jsonb;
  v_count integer;
begin
  select * into j from public.background_jobs where id = p_job;
  if not found then return null; end if;
  -- Account deletion takes profile then model locks too; never invert that order.
  perform 1 from public.profiles where id = j.owner_id for share;
  select * into j from public.background_jobs where id = p_job for update;
  v_now := clock_timestamp();
  if not found or j.kind <> 'model' then return null; end if;
  if j.status = 'succeeded' and j.lease_token = p_lease then return to_jsonb(j); end if;
  if j.status <> 'running' or j.lease_token is distinct from p_lease or j.lease_expires_at <= v_now
     or j.created_at <= v_now - interval '24 hours' then return null; end if;
  if not exists (select 1 from public.profiles where id = j.owner_id and deletion_requested_at is null) then
    raise exception using errcode = 'P0001', message = 'permission_revoked';
  end if;
  v_prefix := j.owner_id::text || '/' || j.reservation_id::text || '/attempts/' || p_lease::text || '/';
  if jsonb_typeof(p_payload) is distinct from 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_file';
  end if;
  if p_payload - array['glb_path','thumbnail_path','tri_count','part_count','bbox'] <> '{}'::jsonb
     or p_payload->>'glb_path' is distinct from v_prefix || 'model.glb'
     or p_payload->>'thumbnail_path' is distinct from v_prefix || 'thumbnail.png'
     or jsonb_typeof(p_payload->'tri_count') is distinct from 'number' or coalesce(p_payload->>'tri_count', '') !~ '^[0-9]+$'
     or jsonb_typeof(p_payload->'part_count') is distinct from 'number' or coalesce(p_payload->>'part_count', '') !~ '^[0-9]+$' then
    raise exception using errcode = 'P0001', message = 'invalid_file';
  end if;
  if (p_payload->>'tri_count')::numeric > 9007199254740991 or (p_payload->>'part_count')::numeric > 2147483647 then
    raise exception using errcode = 'P0001', message = 'invalid_file';
  end if;
  if coalesce(p_payload->'bbox', 'null'::jsonb) <> 'null'::jsonb then
    if jsonb_typeof(p_payload->'bbox') <> 'array' then raise exception using errcode = 'P0001', message = 'invalid_file'; end if;
    if jsonb_array_length(p_payload->'bbox') <> 3 then raise exception using errcode = 'P0001', message = 'invalid_file'; end if;
    for v_axis in select value from jsonb_array_elements(p_payload->'bbox') loop
      if jsonb_typeof(v_axis) <> 'number' then raise exception using errcode = 'P0001', message = 'invalid_file'; end if;
      if (v_axis #>> '{}')::numeric not between 0 and 1000000000000 then
        raise exception using errcode = 'P0001', message = 'invalid_file';
      end if;
    end loop;
  end if;
  v_revision := j.input->'revision';
  if v_revision <> 'null'::jsonb then
    select * into m from public.models where id = j.model_id and owner_id = j.owner_id for update;
    if not found then raise exception using errcode = 'P0001', message = 'permission_revoked'; end if;
    if m.version_number <> (v_revision->>'expected')::integer then
      raise exception using errcode = 'P0001', message = 'revision_conflict';
    end if;
  elsif exists (select 1 from public.models where id = j.model_id) then
    raise exception using errcode = 'P0001', message = 'revision_conflict';
  end if;
  select * into r from public.upload_reservations where id = j.reservation_id and user_id = j.owner_id for update;
  if not found or r.finalized or r.created_at <= clock_timestamp() - interval '24 hours' then
    raise exception using errcode = 'P0001', message = 'reservation_unavailable';
  end if;
  perform 1 from public.job_artifacts where job_id = j.id and owner_id = j.owner_id and lease_token = p_lease
    and state = 'pending' and expires_at > v_now and path in (v_prefix || 'model.glb', v_prefix || 'thumbnail.png') for update;
  get diagnostics v_count = row_count;
  if v_count <> 2 then raise exception using errcode = 'P0001', message = 'invalid_file'; end if;
  -- Construct every original/source/size field from the immutable snapshot, never the worker payload.
  v_payload := p_payload || jsonb_build_object('original_path', j.input #>> '{sources,0,path}',
    'original_format', case when jsonb_array_length(j.input->'sources') > 1 then 'ASSEMBLY' else j.input #>> '{sources,0,format}' end,
    'source_files', j.input->'sources', 'file_size', (select sum((f->>'size')::bigint) from jsonb_array_elements(j.input->'sources') f));
  if v_revision = 'null'::jsonb then
    insert into public.models(id, owner_id, title, description, tags, visibility, original_path, original_format,
      source_files, glb_path, thumbnail_path, file_size, tri_count, part_count, bbox)
    values (j.model_id, j.owner_id, j.input #>> '{details,title}', j.input #>> '{details,description}',
      array(select jsonb_array_elements_text(j.input #> '{details,tags}')), (j.input #>> '{details,visibility}')::public.model_visibility,
      v_payload->>'original_path', v_payload->>'original_format', v_payload->'source_files', v_payload->>'glb_path',
      v_payload->>'thumbnail_path', (v_payload->>'file_size')::bigint, (v_payload->>'tri_count')::bigint,
      (v_payload->>'part_count')::integer, v_payload->'bbox');
    -- Existing triggers create the initial revision and upload activity in this same transaction.
    select id into v_version from public.model_versions where model_id = j.model_id and number = 1;
    update public.upload_reservations set finalized = true where id = r.id;
  else
    v_version := public.commit_model_revision(j.model_id, j.owner_id, r.id, v_payload,
      v_revision->>'label', v_revision->>'notes', (v_revision->>'expected')::integer);
  end if;
  if clock_timestamp() >= least(j.lease_expires_at, j.created_at + interval '24 hours') then
    raise exception using errcode = 'P0001', message = 'dependency_unavailable';
  end if;
  update public.job_artifacts set state = 'retained' where job_id = j.id and lease_token = p_lease
    and path in (v_prefix || 'model.glb', v_prefix || 'thumbnail.png');
  update public.background_jobs set status = 'succeeded', stage = 'ready', version_id = v_version,
    result = jsonb_build_object('modelId', model_id, 'versionId', v_version), error_code = null,
    lease_expires_at = null, updated_at = clock_timestamp(), completed_at = clock_timestamp()
  where id = j.id returning * into j;
  insert into public.job_outbox(job_id, event, generation) values (j.id, 'notify', 0) on conflict do nothing;
  return to_jsonb(j);
end;
$$;

create function public.finish_download_job(p_job uuid, p_lease uuid, p_result jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  j public.background_jobs;
  m public.models;
  v public.model_versions;
  v_now timestamptz;
  v_archive boolean;
  v_path text;
begin
  select * into j from public.background_jobs where id = p_job;
  if not found then return null; end if;
  perform 1 from public.profiles where id in (j.owner_id, (select owner_id from public.models where id = j.model_id))
    order by id for share;
  select * into j from public.background_jobs where id = p_job for update;
  v_now := clock_timestamp();
  if not found or j.kind <> 'download' then return null; end if;
  if j.status in ('succeeded', 'expired') and j.lease_token = p_lease then return to_jsonb(j); end if;
  if j.status <> 'running' or j.lease_token is distinct from p_lease or j.lease_expires_at <= v_now
     or j.created_at <= v_now - interval '24 hours' then return null; end if;
  select * into m from public.models where id = j.model_id for share;
  -- can_view_model() would inspect the SERVICE JWT. Evaluate the same rule for the actual owner.
  if not found or not exists (select 1 from public.profiles where id = j.owner_id and deletion_requested_at is null)
     or not exists (select 1 from public.profiles where id = m.owner_id and deletion_requested_at is null)
     or (m.visibility = 'private' and m.owner_id <> j.owner_id)
     or exists (select 1 from public.blocks where (blocker_id = j.owner_id and blocked_id = m.owner_id)
                                                or (blocker_id = m.owner_id and blocked_id = j.owner_id)) then
    raise exception using errcode = 'P0001', message = 'permission_revoked';
  end if;
  select * into v from public.model_versions where id = j.version_id and model_id = j.model_id for share;
  if not found then raise exception using errcode = 'P0001', message = 'permission_revoked'; end if;
  if jsonb_typeof(p_result) is distinct from 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_file';
  end if;
  if p_result - array['path','filename','archive'] <> '{}'::jsonb
     or jsonb_typeof(p_result->'path') is distinct from 'string'
     or jsonb_typeof(p_result->'filename') is distinct from 'string'
     or length(p_result->>'filename') not between 1 and 200 or p_result->>'filename' ~ '[[:cntrl:]/\\]'
     or p_result->>'filename' in ('.', '..') or jsonb_typeof(p_result->'archive') is distinct from 'boolean' then
    raise exception using errcode = 'P0001', message = 'invalid_file';
  end if;
  v_archive := (p_result->>'archive')::boolean;
  v_path := p_result->>'path';
  if v_archive then
    if j.input->>'format' <> 'original' or v_path <> j.owner_id::text || '/jobs/' || j.id::text || '/' || p_lease::text || '/export.zip' then
      raise exception using errcode = 'P0001', message = 'invalid_file';
    end if;
    perform 1 from public.job_artifacts where job_id = j.id and owner_id = j.owner_id and path = v_path
      and lease_token = p_lease and state = 'pending' and expires_at > v_now for update;
    if not found then raise exception using errcode = 'P0001', message = 'invalid_file'; end if;
    update public.job_artifacts set expires_at = v_now + interval '24 hours' where path = v_path;
  elsif (j.input->>'format' = 'glb' and v_path = v.glb_path)
     or (j.input->>'format' = 'original' and v_path = v.original_path and jsonb_array_length(v.source_files) <= 1) then
    if v_path not like m.owner_id::text || '/%' then
      raise exception using errcode = 'P0001', message = 'invalid_file';
    end if;
  else
    raise exception using errcode = 'P0001', message = 'invalid_file';
  end if;
  if clock_timestamp() >= least(j.lease_expires_at, j.created_at + interval '24 hours') then
    raise exception using errcode = 'P0001', message = 'dependency_unavailable';
  end if;
  update public.background_jobs set status = 'succeeded', stage = 'ready', result = p_result, error_code = null,
    lease_expires_at = null, expires_at = v_now + interval '24 hours', updated_at = v_now, completed_at = v_now
  where id = j.id returning * into j;
  insert into public.job_outbox(job_id, event, generation) values (j.id, 'notify', 0) on conflict do nothing;
  return to_jsonb(j);
end;
$$;

-- Private transition shared by live failure and dead-worker recovery. Not an RPC grant.
create function public.fail_background_job_locked(p_job uuid, p_code text, p_retryable boolean) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare j public.background_jobs; v_now timestamptz; v_delay interval; v_retry boolean;
begin
  select * into j from public.background_jobs where id = p_job for update;
  v_now := clock_timestamp();
  if not found or j.status not in ('queued', 'running', 'retrying') then return null; end if;
  v_delay := case when j.attempts <= 1 then interval '10 seconds' else interval '60 seconds' end;
  v_retry := coalesce(p_retryable, false) and j.attempts > 0 and j.attempts < j.max_attempts
    and v_now + v_delay < j.created_at + interval '24 hours';
  update public.background_jobs set status = case when v_retry then 'retrying' else 'failed' end,
    stage = case when v_retry then 'retrying' else 'failed' end, error_code = p_code,
    available_at = case when v_retry then v_now + v_delay else available_at end,
    completed_at = case when v_retry then null else v_now end,
    lease_token = null, lease_expires_at = null, updated_at = v_now
  where id = j.id returning * into j;
  insert into public.job_outbox(job_id, event, generation, available_at)
    values (j.id, case when v_retry then 'execute' else 'notify' end,
      case when v_retry then j.attempts else 0 end, case when v_retry then j.available_at else v_now end)
    on conflict do nothing;
  return to_jsonb(j);
end;
$$;

create function public.fail_background_job(p_job uuid, p_lease uuid, p_code text, p_retryable boolean) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare j public.background_jobs; v_now timestamptz; v_code text;
begin
  select * into j from public.background_jobs where id = p_job for update;
  v_now := clock_timestamp();
  if not found or j.status <> 'running' or j.lease_token is distinct from p_lease or j.lease_expires_at <= v_now
     or j.created_at <= v_now - interval '24 hours' then return null; end if;
  v_code := case when p_code in ('invalid_file','conversion_failed','resource_limit','dependency_unavailable',
    'permission_revoked','revision_conflict','quota_exceeded','internal_error') then p_code else 'internal_error' end;
  return public.fail_background_job_locked(j.id, v_code, p_retryable);
end;
$$;

create function public.cancel_background_job(p_job uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare j public.background_jobs;
begin
  select * into j from public.background_jobs where id = p_job and owner_id = auth.uid() for update;
  if not found then return null; end if;
  if j.status not in ('queued', 'running', 'retrying') then return to_jsonb(j); end if;
  update public.background_jobs set status = 'cancelled', stage = 'cancelled', lease_token = null, lease_expires_at = null,
    error_code = null, completed_at = clock_timestamp(), updated_at = clock_timestamp() where id = j.id returning * into j;
  insert into public.job_outbox(job_id, event, generation) values (j.id, 'notify', 0) on conflict do nothing;
  return to_jsonb(j);
end;
$$;

create function public.claim_job_events(p_limit integer default 20) returns setof jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare v_now timestamptz := clock_timestamp();
begin
  return query
    with picked as (
      select id from public.job_outbox where published_at is null and available_at <= v_now
        and (lease_expires_at is null or lease_expires_at <= v_now)
      order by available_at, id for update skip locked limit greatest(0, least(coalesce(p_limit, 20), 100))
    ), claimed as (
      update public.job_outbox o set lease_token = gen_random_uuid(), lease_expires_at = v_now + interval '60 seconds',
        attempts = o.attempts + 1 from picked where o.id = picked.id returning o.*
    )
    select to_jsonb(c) || jsonb_build_object('kind', j.kind) from claimed c join public.background_jobs j on j.id = c.job_id;
end;
$$;

create function public.acknowledge_job_event(p_event uuid, p_lease uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  update public.job_outbox set published_at = clock_timestamp(), lease_token = null, lease_expires_at = null
  where id = p_event and lease_token = p_lease and lease_expires_at > clock_timestamp() and published_at is null;
  return found;
end;
$$;

create function public.deliver_job_notification(p_job uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare j public.background_jobs;
begin
  select * into j from public.background_jobs where id = p_job;
  if not found then return false; end if;
  perform 1 from public.profiles where id = j.owner_id and deletion_requested_at is null for share;
  if not found then return false; end if;
  select * into j from public.background_jobs where id = p_job for share;
  if not found or j.status not in ('succeeded', 'failed', 'cancelled', 'expired') then return false; end if;
  insert into public.notifications(owner_id, job_id, kind, message)
  values (j.owner_id, j.id, j.kind, case
    when j.status = 'succeeded' and j.kind = 'model' then 'Your model is ready to view.'
    when j.status = 'succeeded' then 'Your download is ready.'
    when j.status = 'cancelled' then 'Your job was cancelled.'
    when j.status = 'expired' then 'Your prepared download has expired.'
    when j.kind = 'model' then 'Your model could not be processed.'
    else 'Your download could not be prepared.' end) on conflict (job_id) do nothing;
  return found;
end;
$$;

create function public.read_job_notification(p_notification uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  update public.notifications set read_at = coalesce(read_at, clock_timestamp()) where id = p_notification and owner_id = auth.uid();
  return found;
end;
$$;

create function public.recover_background_jobs() returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  j public.background_jobs;
  v_result jsonb;
  v_now timestamptz := clock_timestamp();
  v_retried integer := 0;
  v_failed integer := 0;
  v_expired integer := 0;
  v_replayed integer := 0;
begin
  -- Bounded batches make recovery safe to run frequently and concurrently.
  for j in select * from public.background_jobs b where status in ('queued','running','retrying')
    and (created_at <= v_now - interval '24 hours' or (status = 'running' and lease_expires_at <= v_now)
      or not exists (select 1 from public.profiles p where p.id = b.owner_id and p.deletion_requested_at is null))
    order by created_at, id for update skip locked limit 100 loop
    if j.created_at <= v_now - interval '24 hours' then
      v_result := public.fail_background_job_locked(j.id, 'queue_expired', false);
    elsif not exists (select 1 from public.profiles where id = j.owner_id and deletion_requested_at is null) then
      v_result := public.fail_background_job_locked(j.id, 'permission_revoked', false);
    else
      v_result := public.fail_background_job_locked(j.id, 'dependency_unavailable', true);
    end if;
    if v_result->>'status' = 'retrying' then v_retried := v_retried + 1; else v_failed := v_failed + 1; end if;
  end loop;
  for j in select * from public.background_jobs where kind = 'download' and status = 'succeeded' and expires_at <= v_now
    order by expires_at, id for update skip locked limit 100 loop
    update public.background_jobs set status = 'expired', stage = 'expired', updated_at = v_now where id = j.id;
    v_expired := v_expired + 1;
  end loop;
  -- Publisher-confirmed messages can still be lost administratively. Replay after two
  -- minutes without a claim/notification; job leases and unique notifications dedupe.
  with replay as (
    select o.id from public.job_outbox o join public.background_jobs b on b.id = o.job_id
    where o.published_at <= v_now - interval '2 minutes' and (o.lease_expires_at is null or o.lease_expires_at <= v_now)
      and ((o.event = 'execute' and b.status in ('queued','retrying') and o.generation = b.attempts
            and b.available_at <= v_now and b.created_at > v_now - interval '24 hours')
        or (o.event = 'notify' and b.status in ('succeeded','failed','cancelled','expired')
            and exists (select 1 from public.profiles p where p.id = b.owner_id and p.deletion_requested_at is null)
            and not exists (select 1 from public.notifications n where n.job_id = b.id)))
    order by o.published_at, o.id for update of o skip locked limit 100
  )
  update public.job_outbox o set published_at = null, lease_token = null, lease_expires_at = null, available_at = v_now
    from replay where o.id = replay.id;
  get diagnostics v_replayed = row_count;
  return jsonb_build_object('retried', v_retried, 'failed', v_failed, 'expired', v_expired, 'replayed', v_replayed);
end;
$$;

-- Containment checks include every source path, not just the first original/current GLB.
create function public.job_artifact_is_referenced(p_path text) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  select exists (select 1 from public.models where original_path = p_path or glb_path = p_path or thumbnail_path = p_path
    or source_files @> jsonb_build_array(jsonb_build_object('path', p_path)))
  or exists (select 1 from public.model_versions where original_path = p_path or glb_path = p_path or thumbnail_path = p_path
    or source_files @> jsonb_build_array(jsonb_build_object('path', p_path)));
$$;

create function public.claim_job_cleanup(p_limit integer default 20) returns setof jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  candidate record;
  a public.job_artifacts;
  j public.background_jobs;
  v_now timestamptz;
  v_limit integer := greatest(0, least(coalesce(p_limit, 20), 100));
  v_count integer := 0;
begin
  -- Always lock JOB before ARTIFACT, like registration and completion. Candidate
  -- discovery takes no row locks, so concurrent cleaners cannot invert that order.
  for candidate in select id, job_id from public.job_artifacts
    where (state = 'pending' and expires_at <= clock_timestamp())
       or (state = 'deleting' and cleanup_expires_at <= clock_timestamp())
    order by expires_at, id limit v_limit * 4 loop
    exit when v_count >= v_limit;
    if candidate.job_id is not null then
      perform 1 from public.background_jobs where id = candidate.job_id for update skip locked;
      if not found then continue; end if;
    end if;
    select * into a from public.job_artifacts where id = candidate.id for update skip locked;
    v_now := clock_timestamp();
    if not found or a.expires_at > v_now or a.state not in ('pending', 'deleting')
       or (a.state = 'deleting' and a.cleanup_expires_at > v_now) then continue; end if;
    select * into j from public.background_jobs where id = a.job_id;
    if found and ((j.status = 'running' and j.lease_token = a.lease_token and j.lease_expires_at > v_now)
      or (j.kind = 'download' and j.status = 'succeeded' and j.lease_token = a.lease_token)) then continue; end if;
    if public.job_artifact_is_referenced(a.path) then continue; end if;
    update public.job_artifacts set state = 'deleting', cleanup_expires_at = v_now + interval '60 seconds'
      where id = a.id returning * into a;
    v_count := v_count + 1;
    return next to_jsonb(a);
  end loop;
end;
$$;

create function public.ack_job_cleanup(p_artifact uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  -- No token argument is needed: a path is never resurrected after deleting. Repeated
  -- physical deletes/acks target the same immutable key, even after a cleanup reclaim.
  update public.job_artifacts set state = 'deleted', cleanup_expires_at = null
    where id = p_artifact and state = 'deleting' and not public.job_artifact_is_referenced(path);
  if found then return true; end if;
  return exists (select 1 from public.job_artifacts where id = p_artifact and state = 'deleted');
end;
$$;

-- Defaults differ across Supabase projects: revoke ALL defaults explicitly before
-- granting only caller RPCs or worker RPCs. Helpers/trigger functions get no grant.
revoke all on function
  public.guard_background_job_reservation(),
  public.enqueue_model_job(uuid,uuid,jsonb), public.enqueue_download_job(uuid,uuid,text,uuid),
  public.claim_background_job(uuid), public.advance_background_job(uuid,uuid,text),
  public.register_job_artifact(uuid,uuid,text), public.finish_model_job(uuid,uuid,jsonb),
  public.finish_download_job(uuid,uuid,jsonb), public.fail_background_job_locked(uuid,text,boolean),
  public.fail_background_job(uuid,uuid,text,boolean), public.cancel_background_job(uuid),
  public.claim_job_events(integer), public.acknowledge_job_event(uuid,uuid), public.deliver_job_notification(uuid),
  public.read_job_notification(uuid), public.recover_background_jobs(), public.job_artifact_is_referenced(text),
  public.claim_job_cleanup(integer), public.ack_job_cleanup(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.enqueue_model_job(uuid,uuid,jsonb), public.enqueue_download_job(uuid,uuid,text,uuid),
  public.cancel_background_job(uuid), public.read_job_notification(uuid) to authenticated;
grant execute on function public.claim_background_job(uuid), public.advance_background_job(uuid,uuid,text),
  public.register_job_artifact(uuid,uuid,text), public.finish_model_job(uuid,uuid,jsonb), public.finish_download_job(uuid,uuid,jsonb),
  public.fail_background_job(uuid,uuid,text,boolean), public.claim_job_events(integer), public.acknowledge_job_event(uuid,uuid),
  public.deliver_job_notification(uuid), public.recover_background_jobs(), public.claim_job_cleanup(integer), public.ack_job_cleanup(uuid)
  to service_role;
notify pgrst, 'reload schema';
commit;
