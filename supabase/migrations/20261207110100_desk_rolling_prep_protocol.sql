begin;

-- Reuse the existing account lock, expected-version checks, tombstones,
-- reference checks and business receipt writer behind the two handlers.
alter function desk_private.desk_commit(uuid,jsonb) rename to desk_commit_core;
revoke all on function desk_private.desk_commit_core(uuid,jsonb) from public, anon, authenticated;

create table desk_private.prep_receipts (
  user_id uuid not null references desk_private.prep_coverage(user_id) on delete cascade,
  operation_id uuid not null,
  changes jsonb not null,
  command jsonb not null,
  result jsonb not null,
  primary key (user_id, operation_id)
);
alter table desk_private.prep_receipts enable row level security;
revoke all on desk_private.prep_receipts from public, anon, authenticated;

create function desk_private.prep_state(p jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select case when p is null then null else
    jsonb_strip_nulls(jsonb_build_object(
      'id',p->'id','termId',p->'termId','courseId',p->'courseId','week',p->'week',
      'originalWeek',coalesce(p->'originalWeek',p->'week'),
      'originBasis',coalesce(p->'originBasis','"observed"'::jsonb),
      'done',p->'done','disposition',coalesce(p->'disposition','"active"'::jsonb),
      'mergedInto',p->'mergedInto','position',p->'position','estimateMinutes',p->'estimateMinutes'
    )) end;
$$;

create function desk_private.prep_fingerprint(p_title text) returns text
language sql immutable strict set search_path = '' as $$
  select encode(sha256(convert_to(
    regexp_replace(lower(normalize(p_title,NFKC)),'(?![+#])[[:space:][:punct:]]','','g'),'UTF8')),'hex');
$$;

create function desk_private.prep_day_start(p_day date, p_timezone text) returns timestamptz
language plpgsql stable set search_path = '' as $$
declare
  nominal timestamptz := p_day::timestamp at time zone 'UTC';
  lo timestamptz := nominal - interval '2 days';
  hi timestamptz := nominal + interval '2 days';
  mid timestamptz;
begin
  while hi - lo > interval '1 second' loop
    mid := date_trunc('second', lo + (hi-lo)/2);
    if (mid at time zone p_timezone)::date < p_day then lo := mid;
    else hi := mid;
    end if;
  end loop;
  return hi;
end;
$$;

create function desk_private.prep_week(p_uid uuid, p_at timestamptz)
returns table (week date, timezone text, starts_at timestamptz, ends_at timestamptz)
language plpgsql stable set search_path = '' as $$
declare
  boundary record;
begin
  select c.initial_week,c.initial_timezone into week,timezone
  from desk_private.prep_coverage c where c.user_id=p_uid;
  if not found then return; end if;
  starts_at := desk_private.prep_day_start(week,timezone);
  ends_at := desk_private.prep_day_start(week+7,timezone);
  -- Only timezone boundaries require segment-by-segment work. Skip empty weeks
  -- without changing the civil week label established by the preceding segment.
  for boundary in
    select distinct on (e.effective_at) e.effective_at,e.next_timezone
    from desk_private.prep_events e where e.user_id=p_uid and e.action='timezone' and e.effective_at<=p_at
    order by e.effective_at, e.seq desc, e.item_index desc
  loop
    week := date_trunc('week',(boundary.effective_at - interval '1 second') at time zone timezone)::date + 7;
    starts_at := boundary.effective_at;
    timezone := boundary.next_timezone;
    ends_at := desk_private.prep_day_start(week+7,timezone);
  end loop;
  while ends_at<=p_at loop
    week := week+7;
    starts_at := ends_at;
    ends_at := desk_private.prep_day_start(week+7,timezone);
  end loop;
  return next;
end;
$$;

-- Ownership-only switch. There is intentionally no callable client RPC to enable
-- the protocol. One account switch and all observed baselines commit together.
create function desk_private.enable_rolling_prep(p_uid uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  started timestamptz;
  zone text;
  op uuid := gen_random_uuid();
begin
  perform pg_advisory_xact_lock(hashtextextended(p_uid::text,0));
  if exists(select 1 from desk_private.prep_coverage where user_id=p_uid) then return; end if;
  select payload->>'timezone' into zone from public.desk_entities
    where user_id=p_uid and kind='settings' and id='current' and not deleted;
  if not exists(select 1 from pg_timezone_names where name=zone) then
    raise exception 'A valid Desk timezone is required' using errcode='22023';
  end if;
  if exists(select 1 from public.desk_entities where user_id=p_uid and kind='prepTasks' and not deleted
      and payload ?| array['disposition','originalWeek','originBasis','reason','mergedInto','estimateMinutes']) then
    raise exception 'Legacy Prep rows contain reserved fields; inspect before enabling' using errcode='22023';
  end if;
  started := clock_timestamp();
  insert into desk_private.prep_coverage
    (user_id,protocol,started_at,initial_timezone,initial_week,baseline_seq,last_seq,last_accepted_at) values
    (p_uid,2,started,zone,date_trunc('week',started at time zone zone)::date,1,1,started);
  insert into desk_private.prep_events
    (user_id,seq,item_index,operation_id,task_id,term_id,course_id,action,accepted_at,planning_timezone,
     after_version,after_state,initial_title_fingerprint)
  select p_uid,1,row_number() over(order by id)-1,op,id,payload->>'termId',payload->>'courseId','baseline',
    started,zone,version,desk_private.prep_state(payload),
    case when payload ? 'sourceKey' then desk_private.prep_fingerprint(payload->>'title') end
  from public.desk_entities where user_id=p_uid and kind='prepTasks' and not deleted;
end;
$$;

create function desk_private.set_rolling_prep_writes(p_uid uuid,p_enabled boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(p_uid::text,0));
  update desk_private.prep_coverage set writes_enabled=p_enabled where user_id=p_uid;
  if not found then raise exception 'No Rolling Prep coverage for this account' using errcode='22023'; end if;
end;
$$;

create function desk_private.prep_capture_timezone(
  p_uid uuid, p_op uuid, p_seq bigint, p_index integer, p_at timestamptz, p_zone text,
  p_before text, p_boundary timestamptz
) returns boolean
language plpgsql set search_path = '' as $$
declare
  new_zone text;
begin
  select payload->>'timezone' into new_zone from public.desk_entities
    where user_id=p_uid and kind='settings' and id='current' and not deleted;
  if new_zone is not distinct from p_before then return false; end if;
  if not exists(select 1 from pg_timezone_names where name=new_zone) then
    raise exception 'A valid Desk timezone is required' using errcode='22023';
  end if;
  insert into desk_private.prep_events
    (user_id,seq,item_index,operation_id,action,accepted_at,planning_timezone,effective_at,previous_timezone,next_timezone)
  values (p_uid,p_seq,p_index,p_op,'timezone',p_at,p_zone,p_boundary,p_before,new_zone);
  return true;
end;
$$;

create or replace function desk_private.desk_commit(operation_id uuid, changes jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  covered desk_private.prep_coverage%rowtype;
  accepted timestamptz;
  wk record;
  old_zone text;
  result jsonb;
begin
  if uid is null then raise exception 'Authentication required' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended(uid::text,0));
  if exists(select 1 from desk_private.prep_receipts r where r.user_id=uid and r.operation_id=desk_commit.operation_id) then
    raise exception 'Operation ID belongs to protocol v2' using errcode='22023';
  end if;
  -- Recognize an already accepted v1 request before evaluating the fence.
  if exists(select 1 from public.desk_operations o where o.user_id=uid and o.id=operation_id) then
    return desk_private.desk_commit_core(operation_id,changes);
  end if;
  select * into covered from desk_private.prep_coverage where user_id=uid;
  if not found then return desk_private.desk_commit_core(operation_id,changes); end if;
  if jsonb_typeof(changes)='array' and exists(
    select 1 from jsonb_array_elements(changes) item where item->>'kind'='prepTasks'
  ) then
    raise exception '请升级客户端并导出待同步操作。' using errcode='22023';
  end if;
  if jsonb_typeof(changes) is distinct from 'array' or not exists(
    select 1 from jsonb_array_elements(changes) item where item->>'kind'='settings'
  ) then
    return desk_private.desk_commit_core(operation_id,changes);
  end if;
  accepted := greatest(clock_timestamp(),covered.last_accepted_at);
  select * into wk from desk_private.prep_week(uid,accepted);
  select payload->>'timezone' into old_zone from public.desk_entities
    where user_id=uid and kind='settings' and id='current' and not deleted;
  result := desk_private.desk_commit_core(operation_id,changes);
  if desk_private.prep_capture_timezone(uid,operation_id,covered.last_seq+1,0,
      accepted,wk.timezone,old_zone,wk.ends_at) then
    update desk_private.prep_coverage set last_seq=last_seq+1,last_accepted_at=accepted where user_id=uid;
  end if;
  return result;
end;
$$;

revoke all on function desk_private.prep_state(jsonb),
  desk_private.prep_fingerprint(text),
  desk_private.prep_day_start(date,text), desk_private.prep_week(uuid,timestamptz),
  desk_private.enable_rolling_prep(uuid),
  desk_private.set_rolling_prep_writes(uuid,boolean),
  desk_private.prep_capture_timezone(uuid,uuid,bigint,integer,timestamptz,text,text,timestamptz)
  from public, anon, authenticated;
revoke all on function desk_private.desk_commit(uuid,jsonb) from public, anon;
grant execute on function desk_private.desk_commit(uuid,jsonb) to authenticated;

commit;
