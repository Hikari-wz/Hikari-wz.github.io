begin;

alter table desk_private.prep_coverage
  add column dot_writes_enabled boolean not null default false;

alter table desk_private.prep_events
  drop constraint if exists prep_events_action_check;
alter table desk_private.prep_events
  add constraint prep_events_action_check check (action in (
    'baseline','create','edit','reschedule','complete','reopen','merge','archive',
    'reorder','import','restore','timerFinish','timezone','undo'
  ));

create function desk_private.set_dot_proposal_writes(p_uid uuid, p_enabled boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(p_uid::text, 0));
  update desk_private.prep_coverage set dot_writes_enabled = p_enabled where user_id = p_uid;
  if not found then
    raise exception 'No Rolling Prep coverage for this account' using errcode = '22023';
  end if;
end;
$$;
revoke all on function desk_private.set_dot_proposal_writes(uuid, boolean) from public, anon, authenticated;

create table desk_private.prep_proposals (
  user_id uuid not null references desk_private.prep_coverage(user_id) on delete cascade,
  proposal_id uuid not null,
  proposal_seq bigint not null check (proposal_seq > 0),
  status text not null check (status in ('pending','rejected','applied','undone')),
  version bigint not null default 1 check (version >= 1),
  snapshot_id uuid not null,
  snapshot_observed_at timestamptz not null,
  snapshot_week date not null,
  term_id text not null,
  target_week date not null,
  summary text not null check (char_length(summary) between 1 and 500),
  operation_count integer not null check (operation_count between 1 and 100),
  channel text not null default 'dot_workspace',
  created_at timestamptz not null,
  created_by uuid not null,
  save_operation_id uuid not null,
  decision_at timestamptz,
  decided_by uuid,
  decision_reason text check (decision_reason is null or char_length(decision_reason) between 1 and 500),
  decision_operation_id uuid,
  executed_at timestamptz,
  apply_event_seq bigint,
  undone_at timestamptz,
  undone_by uuid,
  undo_reason text check (undo_reason is null or char_length(undo_reason) between 1 and 500),
  undo_operation_id uuid,
  undo_event_seq bigint,
  request jsonb not null,
  read_set jsonb not null,
  preview jsonb not null,
  effects jsonb not null,
  applied_result jsonb,
  undone_result jsonb,
  primary key (user_id, proposal_id),
  unique (user_id, proposal_seq)
);
create index prep_proposals_order on desk_private.prep_proposals(user_id, proposal_seq desc);
create index prep_proposals_applied on desk_private.prep_proposals(user_id, apply_event_seq desc)
  where status = 'applied';
alter table desk_private.prep_proposals enable row level security;
revoke all on desk_private.prep_proposals from public, anon, authenticated;

create function desk_private.guard_prep_proposal_update() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.user_id is distinct from old.user_id
    or new.proposal_id is distinct from old.proposal_id
    or new.proposal_seq is distinct from old.proposal_seq
    or new.snapshot_id is distinct from old.snapshot_id
    or new.snapshot_observed_at is distinct from old.snapshot_observed_at
    or new.snapshot_week is distinct from old.snapshot_week
    or new.term_id is distinct from old.term_id
    or new.target_week is distinct from old.target_week
    or new.summary is distinct from old.summary
    or new.operation_count is distinct from old.operation_count
    or new.channel is distinct from old.channel
    or new.created_at is distinct from old.created_at
    or new.created_by is distinct from old.created_by
    or new.save_operation_id is distinct from old.save_operation_id
    or new.request is distinct from old.request
    or new.read_set is distinct from old.read_set
    or new.preview is distinct from old.preview
    or new.effects is distinct from old.effects
    or new.version <> old.version + 1 then
    raise exception 'Frozen Dot proposal fields are immutable' using errcode = '22023';
  end if;
  if old.status = 'pending' and new.status in ('rejected', 'applied') then
    return new;
  end if;
  if old.status = 'applied' and new.status = 'undone' then
    if new.decision_at is distinct from old.decision_at
      or new.decided_by is distinct from old.decided_by
      or new.decision_reason is distinct from old.decision_reason
      or new.decision_operation_id is distinct from old.decision_operation_id
      or new.executed_at is distinct from old.executed_at
      or new.apply_event_seq is distinct from old.apply_event_seq
      or new.applied_result is distinct from old.applied_result then
      raise exception 'Applied Dot proposal audit fields are immutable' using errcode = '22023';
    end if;
    return new;
  end if;
  raise exception 'Illegal Dot proposal state transition: % -> %', old.status, new.status
    using errcode = '22023';
end;
$$;
revoke all on function desk_private.guard_prep_proposal_update() from public, anon, authenticated;

create trigger guard_prep_proposal_update
  before update on desk_private.prep_proposals
  for each row execute function desk_private.guard_prep_proposal_update();

-- Per-course load inputs exclude titles, notes and unrelated session activity.
create function desk_private.dot_week_loads(p_uid uuid, term text, weeks text[]) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_object_agg(week,courses),'{}'::jsonb) from (
    select week,jsonb_object_agg(course_id,metric) courses from (
      select e.payload->>'week' week,e.payload->>'courseId' course_id,
        jsonb_build_array(count(*),count(e.payload->>'estimateMinutes'),sum((e.payload->>'estimateMinutes')::numeric::int)) metric
      from public.desk_entities e where e.user_id=p_uid and e.kind='prepTasks' and not e.deleted
        and e.payload->>'termId'=term and not (e.payload->>'done')::boolean
        and coalesce(e.payload->>'disposition','active')='active'
        and (weeks is null or e.payload->>'week'=any(weeks))
      group by 1,2) metrics group by week) totals
$$;
revoke all on function desk_private.dot_week_loads(uuid,text,text[]) from public, anon, authenticated;

-- Extend desk_dot_read so manifest.budgetVersions covers every schedulable Monday
-- of the selected term (preserving null for unsaved future plans) and exposes dotWritesEnabled.
create or replace function desk_private.desk_dot_read(term_id text, target_week date, bind boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  status jsonb;
  observed timestamptz;
  selected text;
  target date;
  current_week date;
  earliest date;
  term_doc jsonb;
  plan_start date;
  plan_end date;
  dot_enabled boolean;
  week_cursor record;
  stats jsonb := '[]';
  summaries jsonb;
  rows jsonb;
  version_index jsonb;
  materials jsonb;
  response jsonb;
  baseline uuid;
  expiry timestamptz;
  i integer;
begin
  if uid is null then raise exception 'Authentication required' using errcode = '42501'; end if;
  perform set_config('response.headers', '[{"Cache-Control":"no-store"}]', true);
  perform pg_advisory_xact_lock(hashtextextended(uid::text, 0));
  status := desk_private.desk_prep_status();
  if status->>'protocol' is distinct from '2' then return '{"protocol":1}'::jsonb; end if;
  select c.writes_enabled and c.dot_writes_enabled into dot_enabled
    from desk_private.prep_coverage c where c.user_id = uid;
  observed := (status->>'serverNow')::timestamptz;
  current_week := (status->>'week')::date;
  target := coalesce(target_week, current_week + 7);
  if not bind and target < current_week and extract(isodow from target) = 1 then target := current_week + 7; end if;
  if bind is null or extract(isodow from target) <> 1 or target < current_week then
    raise exception 'Invalid Dot planning week' using errcode = '22023';
  end if;
  if term_id is null then
    select nullif(e.payload->>'currentTerm', '') into selected from public.desk_entities e
      where e.user_id = uid and e.kind = 'academic' and e.id = 'current' and not e.deleted;
    if selected is null then
      select e.id into selected from public.desk_entities e where e.user_id = uid and e.kind = 'terms' and not e.deleted
        order by coalesce((e.payload->>'archived')::boolean, false), e.ordinal, e.id limit 1;
    end if;
  else
    selected := term_id;
  end if;
  if selected is not null then
    select e.payload into term_doc from public.desk_entities e
      where e.user_id = uid and e.kind = 'terms' and e.id = selected and not e.deleted;
    if not found then raise exception 'Unknown Dot term' using errcode = '22023'; end if;
  end if;
  if bind and selected is null then raise exception 'Dot planning requires a term' using errcode = '22023'; end if;
  earliest := current_week - 42;
  plan_start := earliest;
  plan_end := greatest(current_week + 7, target);
  if term_doc is not null then
    begin
      plan_start := greatest(current_week - 3650,
        least(plan_start, date_trunc('week', (term_doc->>'from')::date::timestamp)::date));
      plan_end := least(current_week + 3650,
        greatest(plan_end, date_trunc('week', (term_doc->>'through')::date::timestamp)::date));
    exception when others then
      null;
    end;
  end if;
  delete from desk_private.dot_snapshots d where d.user_id = uid and d.expires_at <= observed;

  with scope as (
    select e.* from public.desk_entities e where e.user_id = uid
      and (e.kind not in ('prepTasks','prepMaterials','materials','results','assessments','adjustments','sessions','plans','reviews')
        or (e.kind in ('prepTasks','results','assessments') and e.payload->>'termId' = selected)
        or (e.kind = 'adjustments' and e.payload#>>'{proposal,termId}' = selected
          and (e.payload#>>'{proposal,week}' between plan_start::text and plan_end::text
            or e.payload#>>'{proposal,week}' = target::text))
        or (e.kind = 'plans' and (e.id between plan_start::text and plan_end::text or e.id = target::text))
        or (e.kind = 'reviews' and (e.id between earliest::text and (current_week + 7)::text or e.id = target::text))
        or (e.kind = 'sessions' and (e.payload->>'day' between earliest::text and (current_week + 6)::text
          or exists(select 1 from public.desk_entities r where r.user_id = uid and r.kind = 'results' and not r.deleted
            and r.payload->>'termId' = selected and r.payload->>'sessionId' = e.id))))
  )
  select coalesce(jsonb_agg(jsonb_build_object('kind',kind,'id',id,'ordinal',ordinal,'version',version,
    'deleted',false,'payload',case when kind = 'sessions' then payload || '{"note":""}'::jsonb
      else desk_private.dot_redact(payload) end)
    order by kind,id) filter(where not deleted),'[]'::jsonb),
    coalesce(jsonb_agg(jsonb_build_object('kind',kind,'id',id,'version',version,'deleted',deleted,
      'courseId',case when kind = 'prepTasks' then payload->>'courseId' else payload->>'subjectId' end,
      'week',case when kind = 'prepTasks' then payload->>'week' end) order by kind,id),'[]'::jsonb)
  into rows, version_index from scope;
  if octet_length(rows::text) + octet_length(version_index::text) > 64 * 1024 * 1024 then
    return status || jsonb_build_object('tooLarge', true, 'termId', selected, 'dotWritesEnabled', coalesce(dot_enabled, false));
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('id',e.id,'name',desk_private.dot_redact(e.payload->'name'),
    'kind',e.payload->>'kind','courseId',e.payload->>'courseId') order by e.id),'[]'::jsonb)
  into materials from public.desk_entities e where e.user_id = uid and not e.deleted
    and e.kind = 'prepMaterials' and e.payload->>'termId' = selected;

  select * into week_cursor from desk_private.prep_week(uid, observed);
  for i in 0..3 loop
    if current_week - i * 7 < (status->>'initialWeek')::date then
      stats := jsonb_build_array(jsonb_build_object('week', current_week - i * 7, 'coverage', 'unknown', 'courses', null)) || stats;
    else
      stats := jsonb_build_array(jsonb_build_object('week', week_cursor.week,
        'start', week_cursor.starts_at, 'end', week_cursor.ends_at,
        'coverage', case when week_cursor.starts_at < (status->>'startedAt')::timestamptz then 'partial' else 'full' end,
        'courses', desk_private.dot_execution(uid, selected, week_cursor.week, week_cursor.starts_at, week_cursor.ends_at, observed))) || stats;
      if i < 3 and week_cursor.week > (status->>'initialWeek')::date then
        select * into week_cursor from desk_private.prep_week(uid, week_cursor.starts_at - interval '1 microsecond');
      end if;
    end if;
  end loop;
  select coalesce(jsonb_agg(to_jsonb(change_summary) order by change_summary.week, change_summary.action), '[]'::jsonb)
  into summaries from (
    select (span->>'week')::date as week, e.action, count(*) as count
    from desk_private.prep_events e cross join jsonb_array_elements(stats) span where e.user_id = uid and e.term_id = selected
      and e.accepted_at >= (span->>'start')::timestamptz and e.accepted_at < (span->>'end')::timestamptz
      and e.accepted_at <= observed and e.action <> 'baseline'
    group by 1, 2
  ) change_summary;
  response := status || jsonb_build_object('termId', selected, 'targetWeek', target, 'windowStart', earliest,
    'dotWritesEnabled', coalesce(dot_enabled, false),
    'rows', rows, 'versions', version_index, 'materials', materials, 'historyStats', stats, 'historySummary', summaries);
  if octet_length(response::text) + 128 > 64 * 1024 * 1024 then
    return status || jsonb_build_object('tooLarge', true, 'termId', selected, 'dotWritesEnabled', coalesce(dot_enabled, false));
  end if;

  if bind then
    expiry := observed + interval '168 hours';
    insert into desk_private.dot_snapshots(user_id, observed_at, expires_at, term_id, target_week, manifest)
    values(uid, observed, expiry, selected, target, jsonb_build_object('protocol', 2,
      'termId', selected, 'targetWeek', target, 'currentWeek', current_week, 'windowStart', earliest,
      'timezone', status->>'timezone', 'weekStart', status->>'start', 'weekEnd', status->>'end',
      'historyUpper', status->'upper', 'rows', version_index,
      'taskScope', 'allTasksInTerm',
      'weekLoads', desk_private.dot_week_loads(uid,selected,null),
      'resultSessionIds', (select coalesce(jsonb_object_agg(e.id,e.payload->>'sessionId'),'{}'::jsonb)
        from public.desk_entities e where e.user_id=uid and e.kind='results' and not e.deleted
          and e.payload->>'termId'=selected and coalesce(e.payload->>'sessionId','')<>''),
      'recordedSchool', (select coalesce(jsonb_object_agg(week,minutes),'{}'::jsonb)
        from (select week,jsonb_object_agg(subject_id,total) minutes from (
          select date_trunc('week',(s.payload->>'day')::date::timestamp)::date as week,
            sub.id as subject_id,sum((s.payload->>'minutes')::int) total
          from public.desk_entities s join public.desk_entities sub on sub.user_id=s.user_id
            and sub.kind='subjects' and sub.id=s.payload->>'subjectId' and not sub.deleted
            and sub.payload->>'track'='school'
          where s.user_id=uid and s.kind='sessions' and not s.deleted
            and (s.payload->>'day')::date between earliest and (observed at time zone (status->>'timezone'))::date
          group by 1,2) totals group by week) weeks),
      'termCourseIds', (select coalesce(jsonb_agg(c->'subjectId'), '[]'::jsonb)
        from jsonb_array_elements(term_doc->'courses') c),
      'mergeSources', (select coalesce(jsonb_object_agg(e.id,
        jsonb_build_object('target',e.payload->>'mergedInto','version',e.version)), '{}'::jsonb)
        from public.desk_entities e where e.user_id=uid and e.kind='prepTasks' and not e.deleted
          and e.payload->>'termId'=selected and e.payload->>'disposition'='merged'),
      'taskTombstones', (select coalesce(jsonb_object_agg(e.id, e.version), '{}')
        from public.desk_entities e where e.user_id = uid and e.kind = 'prepTasks' and e.deleted),
      'taskGroups', (select coalesce(jsonb_agg(to_jsonb(groups) order by groups.course_id, groups.week), '[]') from (
        select e.payload->>'courseId' as course_id, e.payload->>'week' as week,
          jsonb_agg(e.id order by (e.payload->>'position')::numeric, e.id) as task_ids
        from public.desk_entities e where e.user_id = uid and e.kind = 'prepTasks' and not e.deleted
          and e.payload->>'termId' = selected and coalesce(e.payload->>'disposition', 'active') = 'active'
        group by 1, 2) groups),
      'budgetVersions', (select jsonb_object_agg(week_day::date::text,
        (select e.version from public.desk_entities e where e.user_id = uid and e.kind = 'plans' and e.id = week_day::date::text and not e.deleted))
        from (select generate_series(plan_start::timestamp, plan_end::timestamp, interval '7 days') as week_day union select target::timestamp) weeks)))
    returning id into baseline;
  end if;
  return response || jsonb_build_object('snapshotId', baseline, 'expiresAt', expiry);
end;
$$;
revoke all on function desk_private.desk_dot_read(text, date, boolean) from public, anon;
grant execute on function desk_private.desk_dot_read(text, date, boolean) to authenticated;

create function desk_private.dot_valid_monday(p_val text) returns boolean
language plpgsql immutable set search_path = '' as $$
declare
  d date;
begin
  if p_val is null or p_val !~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' then
    return false;
  end if;
  if substring(p_val, 1, 4)::int not between 1900 and 9998 then
    return false;
  end if;
  begin
    d := p_val::date;
  exception when others then
    return false;
  end;
  return to_char(d, 'YYYY-MM-DD') = p_val and extract(isodow from d) = 1;
end;
$$;
revoke all on function desk_private.dot_valid_monday(text) from public, anon, authenticated;

create function desk_private.dot_valid_int(p_val jsonb, p_min bigint, p_max bigint) returns boolean
language plpgsql immutable set search_path = '' as $$
declare
  num numeric;
begin
  if p_val is null or jsonb_typeof(p_val) <> 'number' then
    return false;
  end if;
  begin
    num := (p_val#>>'{}')::numeric;
  exception when others then
    return false;
  end;
  if trunc(num) <> num then
    return false;
  end if;
  return num >= p_min and num <= p_max;
end;
$$;
revoke all on function desk_private.dot_valid_int(jsonb, bigint, bigint) from public, anon, authenticated;

create function desk_private.dot_assert_no_duplicate_keys(p_val json, p_path text) returns void
language plpgsql immutable set search_path = '' as $$
declare
  v_type text := json_typeof(p_val);
  v_dup text;
  v_entry record;
begin
  if v_type = 'object' then
    select k into v_dup from json_object_keys(p_val) k group by k having count(*) > 1 limit 1;
    if v_dup is not null then
      raise exception '提案 JSON 对象存在重复键 "%": %', v_dup, p_path
        using errcode = '22023', detail = p_path;
    end if;
    for v_entry in select key, value from json_each(p_val) loop
      if json_typeof(v_entry.value) in ('object', 'array') then
        perform desk_private.dot_assert_no_duplicate_keys(v_entry.value, p_path || '.' || v_entry.key);
      end if;
    end loop;
  elsif v_type = 'array' then
    for v_entry in select value, ordinality - 1 as idx from json_array_elements(p_val) with ordinality loop
      if json_typeof(v_entry.value) in ('object', 'array') then
        perform desk_private.dot_assert_no_duplicate_keys(v_entry.value, format('%s[%s]', p_path, v_entry.idx));
      end if;
    end loop;
  end if;
end;
$$;
revoke all on function desk_private.dot_assert_no_duplicate_keys(json, text) from public, anon, authenticated;

create function desk_private.dot_text_length(value text) returns int
language sql immutable strict set search_path = '' as $$
  select length(value) + length(regexp_replace(value, U&'[^\+010000-\+10FFFF]', '', 'g'))
$$;
revoke all on function desk_private.dot_text_length(text) from public, anon, authenticated;

create function desk_private.dot_parse_proposal(p_raw text) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare
  v_json json;
  v_doc jsonb;
  v_ops jsonb := '[]'::jsonb;
  v_op jsonb;
  v_clean_op jsonb;
  v_fields jsonb;
  v_clean_fields jsonb;
  v_ids jsonb;
  v_raw_id jsonb;
  v_norm_id text;
  v_norm_target text;
  v_seen text[];
  v_action text;
  v_idx integer := 0;
  v_uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
  v_id_re constant text := '^[A-Za-z0-9_-]{1,100}$';
begin
  if p_raw is null then
    raise exception '提案 JSON 不能为空。' using errcode = '22023', detail = '$';
  end if;
  if octet_length(p_raw) > 262144 then
    raise exception '提案 JSON 超过 256 KiB UTF-8 上限。' using errcode = '22023', detail = 'DOT_SIZE_LIMIT';
  end if;
  begin
    v_json := p_raw::json;
  exception when others then
    raise exception '提案 JSON 语法无效。' using errcode = '22023', detail = 'DOT_INVALID_JSON';
  end;
  perform desk_private.dot_assert_no_duplicate_keys(v_json, '$');
  v_doc := v_json::jsonb;

  if jsonb_typeof(v_doc) <> 'object' then
    raise exception '提案顶层必须是 JSON 对象。' using errcode = '22023', detail = '$';
  end if;
  if v_doc - array['schemaVersion','proposalId','termId','targetWeek','summary','snapshotId','operations'] <> '{}'::jsonb
    or not (v_doc ?& array['schemaVersion','proposalId','termId','targetWeek','summary','snapshotId','operations']) then
    raise exception '提案顶层字段不符合 strict JSON v1 白名单。' using errcode = '22023', detail = '$';
  end if;
  if not desk_private.dot_valid_int(v_doc->'schemaVersion', 1, 1) then
    raise exception 'schemaVersion 必须为整数 1。' using errcode = '22023', detail = '$.schemaVersion';
  end if;
  if jsonb_typeof(v_doc->'proposalId') <> 'string' or (v_doc->>'proposalId') !~* v_uuid_re then
    raise exception 'proposalId 必须是有效 UUID。' using errcode = '22023', detail = '$.proposalId';
  end if;
  if jsonb_typeof(v_doc->'snapshotId') <> 'string' or (v_doc->>'snapshotId') !~* v_uuid_re then
    raise exception 'snapshotId 必须是有效 UUID。' using errcode = '22023', detail = '$.snapshotId';
  end if;
  if jsonb_typeof(v_doc->'termId') <> 'string' or (v_doc->>'termId') !~ v_id_re then
    raise exception 'termId 格式无效。' using errcode = '22023', detail = '$.termId';
  end if;
  if jsonb_typeof(v_doc->'targetWeek') <> 'string' or not desk_private.dot_valid_monday(v_doc->>'targetWeek') then
    raise exception 'targetWeek 必须是有效周一日期。' using errcode = '22023', detail = '$.targetWeek';
  end if;
  if jsonb_typeof(v_doc->'summary') <> 'string'
    or desk_private.dot_text_length(v_doc->>'summary') > 500
    or (v_doc->>'summary') !~ '[^[:space:]]' then
    raise exception 'summary 必须是 1–500 字非空文本。' using errcode = '22023', detail = '$.summary';
  end if;
  if jsonb_typeof(v_doc->'operations') <> 'array'
    or jsonb_array_length(v_doc->'operations') not between 1 and 100 then
    raise exception 'operations 必须是 1–100 项数组。' using errcode = '22023', detail = '$.operations';
  end if;

  for v_op in select value from jsonb_array_elements(v_doc->'operations') loop
    if jsonb_typeof(v_op) <> 'object'
      or jsonb_typeof(v_op->'action') <> 'string'
      or jsonb_typeof(v_op->'reason') <> 'string'
      or desk_private.dot_text_length(v_op->>'reason') > 500
      or (v_op->>'reason') !~ '[^[:space:]]' then
      raise exception '第 % 项操作缺少有效的 action 或 reason。', v_idx + 1
        using errcode = '22023', detail = format('$.operations[%s]', v_idx);
    end if;
    v_action := v_op->>'action';

    case v_action
      when 'reschedule' then
        if v_op - array['action','reason','taskId','targetWeek'] <> '{}'::jsonb
          or not (v_op ?& array['action','reason','taskId','targetWeek'])
          or jsonb_typeof(v_op->'taskId') <> 'string' or (v_op->>'taskId') !~ v_id_re
          or jsonb_typeof(v_op->'targetWeek') <> 'string' or not desk_private.dot_valid_monday(v_op->>'targetWeek') then
          raise exception '第 % 项 reschedule 字段无效。', v_idx + 1
            using errcode = '22023', detail = format('$.operations[%s]', v_idx);
        end if;
        v_norm_id := case when (v_op->>'taskId') ~* v_uuid_re then lower(v_op->>'taskId') else v_op->>'taskId' end;
        v_clean_op := jsonb_build_object('action','reschedule','reason',v_op->>'reason',
          'taskId',v_norm_id,'targetWeek',v_op->>'targetWeek');

      when 'create' then
        if v_op - array['action','reason','taskId','courseId','week','title','notes','estimateMinutes'] <> '{}'::jsonb
          or not (v_op ?& array['action','reason','taskId','courseId','week','title'])
          or jsonb_typeof(v_op->'taskId') <> 'string' or (v_op->>'taskId') !~* v_uuid_re
          or jsonb_typeof(v_op->'courseId') <> 'string' or (v_op->>'courseId') !~ v_id_re
          or jsonb_typeof(v_op->'week') <> 'string' or not desk_private.dot_valid_monday(v_op->>'week')
          or jsonb_typeof(v_op->'title') <> 'string' or desk_private.dot_text_length(v_op->>'title') > 200 or (v_op->>'title') !~ '[^[:space:]]'
          or (v_op ? 'notes' and (jsonb_typeof(v_op->'notes') <> 'string' or desk_private.dot_text_length(v_op->>'notes') > 10000))
          or (v_op ? 'estimateMinutes' and not desk_private.dot_valid_int(v_op->'estimateMinutes', 1, 10080)) then
          raise exception '第 % 项 create 字段无效。', v_idx + 1
            using errcode = '22023', detail = format('$.operations[%s]', v_idx);
        end if;
        v_clean_op := jsonb_build_object('action','create','reason',v_op->>'reason',
          'taskId',lower(v_op->>'taskId'),'courseId',v_op->>'courseId',
          'week',v_op->>'week','title',v_op->>'title');
        if v_op ? 'notes' then
          v_clean_op := v_clean_op || jsonb_build_object('notes', v_op->>'notes');
        end if;
        if v_op ? 'estimateMinutes' then
          v_clean_op := v_clean_op || jsonb_build_object('estimateMinutes', (v_op->>'estimateMinutes')::numeric::int);
        end if;

      when 'edit' then
        if v_op - array['action','reason','taskId','fields'] <> '{}'::jsonb
          or not (v_op ?& array['action','reason','taskId','fields'])
          or jsonb_typeof(v_op->'taskId') <> 'string' or (v_op->>'taskId') !~ v_id_re
          or jsonb_typeof(v_op->'fields') <> 'object' then
          raise exception '第 % 项 edit 字段无效。', v_idx + 1
            using errcode = '22023', detail = format('$.operations[%s]', v_idx);
        end if;
        v_fields := v_op->'fields';
        if v_fields = '{}'::jsonb or v_fields - array['title','notes','estimateMinutes'] <> '{}'::jsonb then
          raise exception '第 % 项 edit.fields 必须至少包含一项允许字段且不含额外字段。', v_idx + 1
            using errcode = '22023', detail = format('$.operations[%s].fields', v_idx);
        end if;
        v_clean_fields := '{}'::jsonb;
        if v_fields ? 'title' then
          if jsonb_typeof(v_fields->'title') <> 'string'
            or desk_private.dot_text_length(v_fields->>'title') > 200
            or (v_fields->>'title') !~ '[^[:space:]]' then
            raise exception '第 % 项 edit.fields.title 无效。', v_idx + 1
              using errcode = '22023', detail = format('$.operations[%s].fields.title', v_idx);
          end if;
          v_clean_fields := v_clean_fields || jsonb_build_object('title', v_fields->>'title');
        end if;
        if v_fields ? 'notes' then
          if jsonb_typeof(v_fields->'notes') <> 'string' or desk_private.dot_text_length(v_fields->>'notes') > 10000 then
            raise exception '第 % 项 edit.fields.notes 无效。', v_idx + 1
              using errcode = '22023', detail = format('$.operations[%s].fields.notes', v_idx);
          end if;
          v_clean_fields := v_clean_fields || jsonb_build_object('notes', v_fields->>'notes');
        end if;
        if v_fields ? 'estimateMinutes' then
          if v_fields->'estimateMinutes' <> 'null'::jsonb
            and not desk_private.dot_valid_int(v_fields->'estimateMinutes', 1, 10080) then
            raise exception '第 % 项 edit.fields.estimateMinutes 无效。', v_idx + 1
              using errcode = '22023', detail = format('$.operations[%s].fields.estimateMinutes', v_idx);
          end if;
          v_clean_fields := v_clean_fields || jsonb_build_object('estimateMinutes',
            case when v_fields->'estimateMinutes' = 'null'::jsonb then null::int else (v_fields->>'estimateMinutes')::numeric::int end);
        end if;
        v_norm_id := case when (v_op->>'taskId') ~* v_uuid_re then lower(v_op->>'taskId') else v_op->>'taskId' end;
        v_clean_op := jsonb_build_object('action','edit','reason',v_op->>'reason',
          'taskId',v_norm_id,'fields',v_clean_fields);

      when 'merge' then
        if v_op - array['action','reason','taskId','targetTaskId'] <> '{}'::jsonb
          or not (v_op ?& array['action','reason','taskId','targetTaskId'])
          or jsonb_typeof(v_op->'taskId') <> 'string' or (v_op->>'taskId') !~ v_id_re
          or jsonb_typeof(v_op->'targetTaskId') <> 'string' or (v_op->>'targetTaskId') !~ v_id_re then
          raise exception '第 % 项 merge 字段无效。', v_idx + 1
            using errcode = '22023', detail = format('$.operations[%s]', v_idx);
        end if;
        v_norm_id := case when (v_op->>'taskId') ~* v_uuid_re then lower(v_op->>'taskId') else v_op->>'taskId' end;
        v_norm_target := case when (v_op->>'targetTaskId') ~* v_uuid_re then lower(v_op->>'targetTaskId') else v_op->>'targetTaskId' end;
        if v_norm_id = v_norm_target then
          raise exception '第 % 项 merge 字段无效。', v_idx + 1
            using errcode = '22023', detail = format('$.operations[%s]', v_idx);
        end if;
        v_clean_op := jsonb_build_object('action','merge','reason',v_op->>'reason',
          'taskId',v_norm_id,'targetTaskId',v_norm_target);

      when 'archive' then
        if v_op - array['action','reason','taskId'] <> '{}'::jsonb
          or not (v_op ?& array['action','reason','taskId'])
          or jsonb_typeof(v_op->'taskId') <> 'string' or (v_op->>'taskId') !~ v_id_re then
          raise exception '第 % 项 archive 字段无效。', v_idx + 1
            using errcode = '22023', detail = format('$.operations[%s]', v_idx);
        end if;
        v_norm_id := case when (v_op->>'taskId') ~* v_uuid_re then lower(v_op->>'taskId') else v_op->>'taskId' end;
        v_clean_op := jsonb_build_object('action','archive','reason',v_op->>'reason','taskId',v_norm_id);

      when 'reorder' then
        if v_op - array['action','reason','courseId','week','taskIds'] <> '{}'::jsonb
          or not (v_op ?& array['action','reason','courseId','week','taskIds'])
          or jsonb_typeof(v_op->'courseId') <> 'string' or (v_op->>'courseId') !~ v_id_re
          or jsonb_typeof(v_op->'week') <> 'string' or not desk_private.dot_valid_monday(v_op->>'week')
          or jsonb_typeof(v_op->'taskIds') <> 'array'
          or jsonb_array_length(v_op->'taskIds') not between 1 and 500 then
          raise exception '第 % 项 reorder 字段无效。', v_idx + 1
            using errcode = '22023', detail = format('$.operations[%s]', v_idx);
        end if;
        v_ids := '[]'::jsonb;
        v_seen := '{}';
        for v_raw_id in select value from jsonb_array_elements(v_op->'taskIds') loop
          if jsonb_typeof(v_raw_id) <> 'string' then
            raise exception '第 % 项 reorder.taskIds 含非字符串元素。', v_idx + 1
              using errcode = '22023', detail = format('$.operations[%s].taskIds', v_idx);
          end if;
          v_norm_id := case when (v_raw_id#>>'{}') ~* v_uuid_re then lower(v_raw_id#>>'{}') else v_raw_id#>>'{}' end;
          if v_norm_id !~ v_id_re or v_norm_id = any(v_seen) then
            raise exception '第 % 项 reorder.taskIds 含无效或重复标识 "%"。', v_idx + 1, v_norm_id
              using errcode = '22023', detail = format('$.operations[%s].taskIds', v_idx);
          end if;
          v_seen := array_append(v_seen, v_norm_id);
          v_ids := v_ids || jsonb_build_array(v_norm_id);
        end loop;
        v_clean_op := jsonb_build_object('action','reorder','reason',v_op->>'reason',
          'courseId',v_op->>'courseId','week',v_op->>'week','taskIds',v_ids);

      else
        raise exception '不支持的操作类型 "%"。', v_action
          using errcode = '22023', detail = format('$.operations[%s].action', v_idx);
    end case;

    v_ops := v_ops || jsonb_build_array(v_clean_op);
    v_idx := v_idx + 1;
  end loop;

  return jsonb_build_object(
    'schemaVersion', 1,
    'proposalId', lower(v_doc->>'proposalId'),
    'termId', v_doc->>'termId',
    'targetWeek', v_doc->>'targetWeek',
    'summary', v_doc->>'summary',
    'snapshotId', lower(v_doc->>'snapshotId'),
    'operations', v_ops
  );
end;
$$;
revoke all on function desk_private.dot_parse_proposal(text) from public, anon, authenticated;

create function desk_private.dot_canonical_task(p_task jsonb) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare
  v_disp text;
  v_out jsonb;
begin
  if p_task is null then return null; end if;
  v_disp := coalesce(p_task->>'disposition', 'active');
  v_out := jsonb_build_object(
    'id', p_task->>'id',
    'courseId', p_task->>'courseId',
    'termId', p_task->>'termId',
    'week', p_task->>'week',
    'originalWeek', coalesce(p_task->>'originalWeek', p_task->>'week'),
    'originBasis', coalesce(p_task->>'originBasis', 'observed'),
    'title', p_task->>'title',
    'notes', p_task->>'notes',
    'done', (p_task->>'done')::boolean,
    'position', (p_task->>'position')::bigint,
    'disposition', v_disp
  );
  if p_task ? 'sourceKey' then
    v_out := v_out || jsonb_build_object('sourceKey', p_task->>'sourceKey');
  end if;
  if v_disp <> 'active' and p_task ? 'reason' then
    v_out := v_out || jsonb_build_object('reason', p_task->>'reason');
  end if;
  if v_disp = 'merged' and p_task ? 'mergedInto' then
    v_out := v_out || jsonb_build_object('mergedInto', p_task->>'mergedInto');
  end if;
  if p_task ? 'estimateMinutes' and p_task->'estimateMinutes' <> 'null'::jsonb then
    v_out := v_out || jsonb_build_object('estimateMinutes', (p_task->>'estimateMinutes')::numeric::int);
  end if;
  return v_out;
end;
$$;
revoke all on function desk_private.dot_canonical_task(jsonb) from public, anon, authenticated;

-- Mirror Academic targetAt(data, term, evalAt, false) for week >= currentWeek.
create function desk_private.dot_course_targets(
  p_uid uuid,
  p_term jsonb,
  p_week date,
  p_current_week date,
  p_at timestamptz,
  p_zone text
) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_eval_at timestamptz;
  v_clock_day text;
  v_clock_min integer;
  v_eval_ms bigint;
  v_settings jsonb;
  v_other_id text;
  v_untimed integer;
  v_reserve double precision := coalesce((p_term->>'reserve')::double precision, 0);
  v_schedule jsonb := '[]'::jsonb;
  v_course jsonb;
  v_cid text;
  v_sub_archived boolean;
  v_checklist_done boolean;
  v_req_ids jsonb;
  v_direct_count integer;
  v_exam_day date;
  v_due integer;
  v_stale boolean;
  v_eligible boolean;
  v_explicit boolean;
  v_task_win boolean;
  v_activated boolean;
  v_active boolean;
  v_raw_weights jsonb := '{}'::jsonb;
  v_weight_sum double precision := 0;
  v_w double precision;
  v_natural jsonb := '{}'::jsonb;
  v_target jsonb := '{}'::jsonb;
  v_manual jsonb := p_term->'manual';
  v_adj_after jsonb;
  v_kv record;
begin
  if p_week < p_current_week then
    return '{}'::jsonb;
  end if;
  v_eval_at := case when p_week = p_current_week then p_at else desk_private.prep_day_start(p_week, p_zone) end;
  v_clock_day := to_char((v_eval_at at time zone p_zone)::date, 'YYYY-MM-DD');
  v_clock_min := extract(hour from (v_eval_at at time zone p_zone))::int * 60
    + extract(minute from (v_eval_at at time zone p_zone))::int;
  v_eval_ms := floor(extract(epoch from v_eval_at) * 1000)::bigint;

  select e.payload into v_settings from public.desk_entities e
    where e.user_id = p_uid and e.kind = 'settings' and e.id = 'current' and not e.deleted;
  select coalesce(e.payload->>'otherId', '') into v_other_id from public.desk_entities e
    where e.user_id = p_uid and e.kind = 'academic' and e.id = 'current' and not e.deleted;
  v_untimed := case v_settings->>'untimedExam'
    when 'midday' then 720
    when 'startOfDay' then 0
    else 1440
  end;

  select coalesce(jsonb_agg(item order by item->>'day', (item->>'cutoff')::int, item->>'id'), '[]'::jsonb)
  into v_schedule
  from (
    select jsonb_build_object(
      'id', coalesce(nullif(a.payload#>>'{examDraft,id}',''), a.id),
      'subjectId', a.payload->>'subjectId',
      'kind', a.payload->>'kind',
      'certainty', a.payload->>'certainty',
      'status', a.payload->>'status',
      'day', coalesce(a.payload->>'day',''),
      'prepare', coalesce(a.payload->>'prepare',''),
      'required', coalesce((a.payload->>'required')::boolean, false),
      'cutoff', case when coalesce(a.payload->>'time','') <> ''
        then substring(a.payload->>'time',1,2)::int * 60 + substring(a.payload->>'time',4,2)::int
        else v_untimed end
    ) as item
    from public.desk_entities a
    where a.user_id = p_uid and a.kind = 'assessments' and not a.deleted
      and a.payload->>'termId' = p_term->>'id'
      and coalesce(a.payload->>'examId','') = ''
    union all
    select jsonb_build_object(
      'id', ex.id,
      'subjectId', ex.payload->>'subjectId',
      'kind', 'exam',
      'certainty', 'confirmed',
      'status', ex.payload->>'status',
      'day', coalesce(ex.payload->>'day',''),
      'prepare', coalesce((select d.payload->>'prepare' from public.desk_entities d
        where d.user_id = p_uid and d.kind = 'assessments' and not d.deleted
          and d.payload->>'termId' = p_term->>'id' and d.payload->>'examId' = ex.id limit 1), ''),
      'required', coalesce((select (d.payload->>'required')::boolean from public.desk_entities d
        where d.user_id = p_uid and d.kind = 'assessments' and not d.deleted
          and d.payload->>'termId' = p_term->>'id' and d.payload->>'examId' = ex.id limit 1), false),
      'cutoff', case when coalesce(ex.payload->>'end','') <> ''
        then substring(ex.payload->>'end',1,2)::int * 60 + substring(ex.payload->>'end',4,2)::int
        else greatest(case when coalesce(ex.payload->>'start','') <> ''
          then substring(ex.payload->>'start',1,2)::int * 60 + substring(ex.payload->>'start',4,2)::int + 1
          else 0 end, v_untimed) end
    ) as item
    from public.desk_entities ex
    join public.desk_entities s on s.user_id = ex.user_id and s.kind = 'subjects'
      and not s.deleted and s.id = ex.payload->>'subjectId' and s.payload->>'track' = 'school'
    where ex.user_id = p_uid and ex.kind = 'exams' and not ex.deleted
      and (ex.payload->>'day') >= (p_term->>'from') and (ex.payload->>'day') <= (p_term->>'through')
  ) sched;

  for v_course in select value from jsonb_array_elements(coalesce(p_term->'courses', '[]'::jsonb)) loop
    v_cid := v_course->>'subjectId';
    select coalesce((s.payload->>'archived')::boolean, false) into v_sub_archived
      from public.desk_entities s where s.user_id = p_uid and s.kind = 'subjects' and not s.deleted and s.id = v_cid;
    v_sub_archived := coalesce(v_sub_archived, true);

    v_checklist_done := false;
    if jsonb_typeof(v_course->'checklist') = 'array' and jsonb_array_length(v_course->'checklist') > 0 then
      select coalesce(jsonb_agg(it->>'id' order by it->>'id'), '[]'::jsonb),
        coalesce(bool_and(it->>'certainty' = 'confirmed' and it->>'status' = 'completed'), true)
      into v_req_ids, v_checklist_done
      from jsonb_array_elements(v_schedule) it
      where it->>'subjectId' = v_cid and (it->>'required')::boolean and it->>'status' <> 'cancelled';
      if v_req_ids is distinct from v_course->'checklist' then
        v_checklist_done := false;
      end if;
    end if;

    select count(*),
      min((it->>'day')::date) filter (where it->>'kind' = 'exam'),
      coalesce(bool_or(v_clock_day >= coalesce(nullif(it->>'prepare',''), to_char((it->>'day')::date - 7, 'YYYY-MM-DD'))), false)
    into v_direct_count, v_exam_day, v_task_win
    from jsonb_array_elements(v_schedule) it
    where it->>'subjectId' = v_cid
      and it->>'status' = 'scheduled' and it->>'certainty' = 'confirmed' and coalesce(it->>'day','') <> ''
      and ((it->>'day') > v_clock_day or ((it->>'day') = v_clock_day and v_clock_min < (it->>'cutoff')::int));

    select exists(
      select 1 from jsonb_array_elements(v_schedule) it
      where it->>'subjectId' = v_cid and it->>'kind' = 'exam'
        and it->>'status' = 'scheduled' and it->>'certainty' = 'confirmed' and coalesce(it->>'day','') <> ''
        and not ((it->>'day') > v_clock_day or ((it->>'day') = v_clock_day and v_clock_min < (it->>'cutoff')::int))
    ) and v_direct_count = 0 into v_stale;

    v_due := case when v_exam_day is not null then (v_exam_day - v_clock_day::date) else 999999 end;
    v_eligible := v_clock_day >= (p_term->>'from') and v_clock_day <= (p_term->>'through')
      and not coalesce((p_term->>'archived')::boolean, false)
      and not coalesce((v_course->>'disabled')::boolean, false)
      and coalesce(v_course->>'status','') <> 'completed'
      and not v_sub_archived and not v_checklist_done;
    v_explicit := (coalesce(v_course->>'from','') <> '' or coalesce(v_course->>'through','') <> '')
      and (coalesce(v_course->>'from','') = '' or v_clock_day >= (v_course->>'from'))
      and (coalesce(v_course->>'through','') = '' or v_clock_day <= (v_course->>'through'));
    v_activated := (v_course->>'activation') = 'on'
      or ((v_course->>'activation') = 'auto' and not v_stale
        and ((v_course->>'mode') = 'ability' or v_explicit
          or case when (v_course->>'mode') = 'bank' then v_due <= 14 else v_task_win end));
    v_active := v_eligible and v_activated and coalesce(v_course->>'status','') <> 'achieved';

    if v_active and v_cid <> v_other_id
      and jsonb_typeof(v_course->'credits') = 'number'
      and jsonb_typeof(v_course->'finalShare') = 'number'
      and jsonb_typeof(v_course->'cost') = 'number' then
      v_w := (v_course->>'credits')::double precision
        * (v_course->>'finalShare')::double precision
        * (v_course->>'cost')::double precision;
      if v_w > 0 then
        v_raw_weights := v_raw_weights || jsonb_build_object(v_cid, to_jsonb(v_w));
        v_weight_sum := v_weight_sum + v_w;
      end if;
    end if;
  end loop;

  if v_weight_sum > 0 then
    for v_kv in select key, (value#>>'{}')::double precision as raw from jsonb_each(v_raw_weights) loop
      v_natural := v_natural || jsonb_build_object(v_kv.key, to_jsonb(v_kv.raw / v_weight_sum * (1.0 - v_reserve)));
    end loop;
    v_natural := v_natural || jsonb_build_object('@reserve', to_jsonb(v_reserve));
  end if;

  v_target := v_natural;
  if jsonb_typeof(v_manual) = 'object' and v_natural <> '{}'::jsonb then
    if (select array_agg(k order by k) from jsonb_object_keys(v_manual) k)
       = (select array_agg(k order by k) from jsonb_object_keys(v_natural) k)
       and (v_manual->>'@reserve')::double precision = v_reserve then
      v_target := v_manual;
    end if;
  end if;

  select a.payload#>'{proposal,after}' into v_adj_after
  from public.desk_entities a
  where a.user_id = p_uid and a.kind = 'adjustments' and not a.deleted
    and a.payload#>>'{proposal,termId}' = p_term->>'id'
    and a.payload#>>'{proposal,week}' = to_char(p_week, 'YYYY-MM-DD')
    and jsonb_typeof(a.payload->'appliedAt') = 'number'
    and (a.payload->>'appliedAt')::bigint <= v_eval_ms
    and (a.payload->'endedAt' = 'null'::jsonb or (a.payload->>'endedAt')::bigint > v_eval_ms)
    and jsonb_typeof(a.payload#>'{proposal,before}') = 'object'
    and (select array_agg(k order by k) from jsonb_object_keys(a.payload#>'{proposal,before}') k)
        = (select array_agg(k order by k) from jsonb_object_keys(v_target) k)
    and not exists (
      select 1 from jsonb_each(v_target) cur(k, v)
      where abs((v#>>'{}')::double precision - ((a.payload#>'{proposal,before}'->>cur.k)::double precision)) > 1e-9
    )
  order by a.ordinal, a.id limit 1;

  if v_adj_after is not null and jsonb_typeof(v_adj_after) = 'object' then
    v_target := v_adj_after;
  end if;
  return v_target;
end;
$$;
revoke all on function desk_private.dot_course_targets(uuid, jsonb, date, date, timestamptz, text) from public, anon, authenticated;

-- Crop the required read-set strictly from the original dot_snapshots manifest.
-- Never backfills missing observations from live desk_entities.
create function desk_private.dot_crop_read_set(
  p_manifest jsonb,
  p_request jsonb
) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_term_id text := p_request->>'termId';
  v_target_week text := p_request->>'targetWeek';
  v_snap_week date;
  v_rows jsonb := coalesce(p_manifest->'rows', '[]'::jsonb);
  v_tombstones jsonb := coalesce(p_manifest->'taskTombstones', '{}'::jsonb);
  v_task_groups jsonb := coalesce(p_manifest->'taskGroups', '[]'::jsonb);
  v_budgets_all jsonb := coalesce(p_manifest->'budgetVersions', '{}'::jsonb);
  v_op jsonb;
  v_row jsonb;
  v_dst_row jsonb;
  v_tid text;
  v_created text[] := '{}';
  v_direct jsonb := '{}'::jsonb;
  v_courses text[] := '{}';
  v_weeks text[] := '{}';
  v_group_pairs jsonb := '[]'::jsonb;
  v_settings_ver bigint;
  v_term_ver bigint;
  v_term_courses text[] := '{}';
  v_subjects jsonb := '{}'::jsonb;
  v_groups jsonb := '[]'::jsonb;
  v_budgets jsonb := '{}'::jsonb;
  v_exams jsonb := '{}'::jsonb;
  v_assessments jsonb := '{}'::jsonb;
  v_results jsonb := '{}'::jsonb;
  v_adjustments jsonb := '{}'::jsonb;
  v_pair record;
  v_w text;
  v_g_ids jsonb;
  v_g_vers jsonb;
  v_uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
begin
  if jsonb_typeof(p_manifest) <> 'object'
    or p_manifest->>'protocol' is distinct from '2'
    or jsonb_typeof(p_manifest->'weekLoads') is distinct from 'object'
    or jsonb_typeof(p_manifest->'recordedSchool') is distinct from 'object'
    or jsonb_typeof(p_manifest->'termCourseIds') is distinct from 'array'
    or jsonb_typeof(p_manifest->'mergeSources') is distinct from 'object'
    or p_manifest->>'taskScope' is distinct from 'allTasksInTerm'
    or p_manifest->>'termId' is distinct from v_term_id
    or p_manifest->>'targetWeek' is distinct from v_target_week
    or not desk_private.dot_valid_monday(p_manifest->>'currentWeek') then
    raise exception '原始规划基线覆盖范围与提案学期或目标周不符，请重新读取快照。'
      using errcode = '22023', detail = 'DOT_SNAPSHOT_SCOPE';
  end if;
  v_snap_week := (p_manifest->>'currentWeek')::date;

  select (r->>'version')::bigint into v_settings_ver
  from jsonb_array_elements(v_rows) r
  where r->>'kind' = 'settings' and r->>'id' = 'current' and not (r->>'deleted')::boolean;

  select (r->>'version')::bigint into v_term_ver
  from jsonb_array_elements(v_rows) r
  where r->>'kind' = 'terms' and r->>'id' = v_term_id and not (r->>'deleted')::boolean;

  if v_settings_ver is null or v_term_ver is null then
    raise exception '原始规划基线缺少必需的设置或学期版本信息。'
      using errcode = '22023', detail = 'DOT_SNAPSHOT_SCOPE';
  end if;

  for v_op in select value from jsonb_array_elements(p_request->'operations') loop
    case v_op->>'action'
      when 'create' then
        v_tid := lower(v_op->>'taskId');
        if exists (
          select 1 from jsonb_array_elements(v_rows) r
          where r->>'kind' = 'prepTasks' and lower(r->>'id') = v_tid
        ) or exists (
          select 1 from jsonb_object_keys(v_tombstones) k where lower(k) = v_tid
        ) then
          raise exception '新建任务 UUID "%" 在原规划基线中已存在或曾被删除。', v_op->>'taskId'
            using errcode = '22023', detail = 'DOT_TASK_EXISTS';
        end if;
        if not (v_tid = any(v_created)) then v_created := array_append(v_created, v_tid); end if;
        if not ((v_op->>'courseId') = any(v_courses)) then v_courses := array_append(v_courses, v_op->>'courseId'); end if;
        if not ((v_op->>'week') = any(v_weeks)) then v_weeks := array_append(v_weeks, v_op->>'week'); end if;
        v_group_pairs := v_group_pairs || jsonb_build_array(jsonb_build_object('courseId', v_op->>'courseId', 'week', v_op->>'week'));

      when 'reschedule' then
        v_tid := v_op->>'taskId';
        if lower(v_tid) = any(v_created) then
          raise exception '同一提案不能对新建任务 "%" 再次执行 reschedule。', v_tid
            using errcode = '22023';
        end if;
        select r into v_row from jsonb_array_elements(v_rows) r
          where r->>'kind' = 'prepTasks' and not (r->>'deleted')::boolean
            and (r->>'id' = v_tid or (v_tid ~* v_uuid_re and lower(r->>'id') = lower(v_tid)))
          order by (r->>'id' = v_tid) desc, r->>'id' limit 1;
        if v_row is null or v_row->>'courseId' is null or v_row->>'week' is null then
          raise exception '原规划基线中不存在活动任务 "%"，禁止从当前数据库补足读集。', v_tid
            using errcode = '22023', detail = 'DOT_SNAPSHOT_SCOPE';
        end if;
        v_direct := v_direct || jsonb_build_object(v_row->>'id', (v_row->>'version')::bigint);
        if not ((v_row->>'courseId') = any(v_courses)) then v_courses := array_append(v_courses, v_row->>'courseId'); end if;
        if not ((v_row->>'week') = any(v_weeks)) then v_weeks := array_append(v_weeks, v_row->>'week'); end if;
        if not ((v_op->>'targetWeek') = any(v_weeks)) then v_weeks := array_append(v_weeks, v_op->>'targetWeek'); end if;
        v_group_pairs := v_group_pairs
          || jsonb_build_array(jsonb_build_object('courseId', v_row->>'courseId', 'week', v_row->>'week'))
          || jsonb_build_array(jsonb_build_object('courseId', v_row->>'courseId', 'week', v_op->>'targetWeek'));

      when 'edit', 'archive' then
        v_tid := v_op->>'taskId';
        if lower(v_tid) = any(v_created) then
          raise exception '同一提案不能对新建任务 "%" 再次执行 %。', v_tid, v_op->>'action'
            using errcode = '22023';
        end if;
        select r into v_row from jsonb_array_elements(v_rows) r
          where r->>'kind' = 'prepTasks' and not (r->>'deleted')::boolean
            and (r->>'id' = v_tid or (v_tid ~* v_uuid_re and lower(r->>'id') = lower(v_tid)))
          order by (r->>'id' = v_tid) desc, r->>'id' limit 1;
        if v_row is null or v_row->>'courseId' is null or v_row->>'week' is null then
          raise exception '原规划基线中不存在活动任务 "%"，禁止从当前数据库补足读集。', v_tid
            using errcode = '22023', detail = 'DOT_SNAPSHOT_SCOPE';
        end if;
        v_direct := v_direct || jsonb_build_object(v_row->>'id', (v_row->>'version')::bigint);
        if not ((v_row->>'courseId') = any(v_courses)) then v_courses := array_append(v_courses, v_row->>'courseId'); end if;
        if not ((v_row->>'week') = any(v_weeks)) then v_weeks := array_append(v_weeks, v_row->>'week'); end if;
        v_group_pairs := v_group_pairs || jsonb_build_array(jsonb_build_object('courseId', v_row->>'courseId', 'week', v_row->>'week'));

      when 'merge' then
        if lower(v_op->>'taskId') = any(v_created) then
          raise exception '同一提案不能将新建任务 "%" 作为合并来源。', v_op->>'taskId'
            using errcode = '22023';
        end if;
        select r into v_row from jsonb_array_elements(v_rows) r
          where r->>'kind' = 'prepTasks' and not (r->>'deleted')::boolean
            and (r->>'id' = (v_op->>'taskId') or ((v_op->>'taskId') ~* v_uuid_re and lower(r->>'id') = lower(v_op->>'taskId')))
          order by (r->>'id' = (v_op->>'taskId')) desc, r->>'id' limit 1;
        if v_row is null or v_row->>'courseId' is null or v_row->>'week' is null then
          raise exception '原规划基线中不存在合并来源任务 "%"。', v_op->>'taskId'
            using errcode = '22023', detail = 'DOT_SNAPSHOT_SCOPE';
        end if;
        v_direct := v_direct || jsonb_build_object(v_row->>'id', (v_row->>'version')::bigint);
        if not ((v_row->>'courseId') = any(v_courses)) then v_courses := array_append(v_courses, v_row->>'courseId'); end if;
        if not ((v_row->>'week') = any(v_weeks)) then v_weeks := array_append(v_weeks, v_row->>'week'); end if;
        v_group_pairs := v_group_pairs || jsonb_build_array(jsonb_build_object('courseId', v_row->>'courseId', 'week', v_row->>'week'));

        if not (lower(v_op->>'targetTaskId') = any(v_created)) then
          select r into v_dst_row from jsonb_array_elements(v_rows) r
            where r->>'kind' = 'prepTasks' and not (r->>'deleted')::boolean
              and (r->>'id' = (v_op->>'targetTaskId') or ((v_op->>'targetTaskId') ~* v_uuid_re and lower(r->>'id') = lower(v_op->>'targetTaskId')))
            order by (r->>'id' = (v_op->>'targetTaskId')) desc, r->>'id' limit 1;
          if v_dst_row is null or v_dst_row->>'courseId' is null or v_dst_row->>'week' is null then
            raise exception '原规划基线中不存在合并目标任务 "%"。', v_op->>'targetTaskId'
              using errcode = '22023', detail = 'DOT_SNAPSHOT_SCOPE';
          end if;
          v_direct := v_direct || jsonb_build_object(v_dst_row->>'id', (v_dst_row->>'version')::bigint);
          if not ((v_dst_row->>'courseId') = any(v_courses)) then v_courses := array_append(v_courses, v_dst_row->>'courseId'); end if;
          if not ((v_dst_row->>'week') = any(v_weeks)) then v_weeks := array_append(v_weeks, v_dst_row->>'week'); end if;
          v_group_pairs := v_group_pairs || jsonb_build_array(jsonb_build_object('courseId', v_dst_row->>'courseId', 'week', v_dst_row->>'week'));
        end if;

      when 'reorder' then
        if not ((v_op->>'courseId') = any(v_courses)) then v_courses := array_append(v_courses, v_op->>'courseId'); end if;
        if not ((v_op->>'week') = any(v_weeks)) then v_weeks := array_append(v_weeks, v_op->>'week'); end if;
        v_group_pairs := v_group_pairs || jsonb_build_array(jsonb_build_object('courseId', v_op->>'courseId', 'week', v_op->>'week'));
        for v_tid in select jsonb_array_elements_text(v_op->'taskIds') loop
          if not (lower(v_tid) = any(v_created)) then
            select r into v_row from jsonb_array_elements(v_rows) r
              where r->>'kind' = 'prepTasks' and not (r->>'deleted')::boolean
                and (r->>'id' = v_tid or (v_tid ~* v_uuid_re and lower(r->>'id') = lower(v_tid)))
              order by (r->>'id' = v_tid) desc, r->>'id' limit 1;
            if v_row is null then
              raise exception '原规划基线中不存在排序任务 "%"。', v_tid
                using errcode = '22023', detail = 'DOT_SNAPSHOT_SCOPE';
            end if;
            v_direct := v_direct || jsonb_build_object(v_row->>'id', (v_row->>'version')::bigint);
          end if;
        end loop;
    end case;
  end loop;

  v_term_courses := array(select jsonb_array_elements_text(p_manifest->'termCourseIds'));

  select coalesce(jsonb_object_agg(r->>'id', (r->>'version')::bigint), '{}'::jsonb)
  into v_subjects
  from jsonb_array_elements(v_rows) r
  where r->>'kind' = 'subjects' and not (r->>'deleted')::boolean
    and ((r->>'id') = any(v_courses) or (r->>'id') = any(v_term_courses));

  for v_pair in
    select distinct p->>'courseId' as course_id, p->>'week' as week
    from jsonb_array_elements(v_group_pairs) p
    order by 1, 2
  loop
    select coalesce(g->'task_ids', '[]'::jsonb) into v_g_ids
    from jsonb_array_elements(v_task_groups) g
    where g->>'course_id' = v_pair.course_id and g->>'week' = v_pair.week;
    v_g_ids := coalesce(v_g_ids, '[]'::jsonb);

    select coalesce(jsonb_object_agg(r->>'id', (r->>'version')::bigint), '{}'::jsonb)
    into v_g_vers
    from jsonb_array_elements(v_rows) r
    where r->>'kind' = 'prepTasks' and not (r->>'deleted')::boolean
      and v_g_ids @> jsonb_build_array(r->>'id');

    if jsonb_array_length(v_g_ids) <> (select count(*) from jsonb_object_keys(v_g_vers)) then
      raise exception '原始规划基线的组成员版本不完整（% · %）。', v_pair.course_id, v_pair.week
        using errcode = '22023', detail = 'DOT_SNAPSHOT_SCOPE';
    end if;

    v_groups := v_groups || jsonb_build_array(jsonb_build_object(
      'courseId', v_pair.course_id,
      'week', v_pair.week,
      'taskIds', v_g_ids,
      'memberVersions', v_g_vers
    ));
  end loop;

  foreach v_w in array v_weeks loop
    if v_w::date >= v_snap_week then
      if not (v_budgets_all ? v_w) then
        raise exception '原始规划基线未覆盖周次 "%" 的预算观察范围，禁止从最新数据库补足。', v_w
          using errcode = '22023', detail = 'DOT_SNAPSHOT_SCOPE';
      end if;
      v_budgets := v_budgets || jsonb_build_object(v_w, v_budgets_all->v_w);
    end if;
  end loop;

  select coalesce(jsonb_object_agg(r->>'id', (r->>'version')::bigint), '{}'::jsonb)
  into v_exams
  from jsonb_array_elements(v_rows) r
  where r->>'kind' = 'exams' and not (r->>'deleted')::boolean
    and ((r->>'courseId') = any(v_courses) or (r->>'courseId') = any(v_term_courses));

  select coalesce(jsonb_object_agg(r->>'id', (r->>'version')::bigint), '{}'::jsonb)
  into v_assessments
  from jsonb_array_elements(v_rows) r
  where r->>'kind' = 'assessments' and not (r->>'deleted')::boolean;

  select coalesce(jsonb_object_agg(r->>'id', (r->>'version')::bigint), '{}'::jsonb)
  into v_results
  from jsonb_array_elements(v_rows) r
  where r->>'kind' = 'results' and not (r->>'deleted')::boolean
    and (r->>'courseId') = any(v_courses);

  select coalesce(jsonb_object_agg(r->>'id', (r->>'version')::bigint), '{}'::jsonb)
  into v_adjustments
  from jsonb_array_elements(v_rows) r
  where r->>'kind' = 'adjustments' and not (r->>'deleted')::boolean;

  return jsonb_build_object(
    'scope', jsonb_build_object(
      'termId', v_term_id,
      'courses', coalesce((select jsonb_agg(c order by c) from unnest(v_courses) c), '[]'::jsonb),
      'termCourses', coalesce((select jsonb_agg(c order by c) from unnest(v_term_courses) c), '[]'::jsonb),
      'weeks', coalesce((select jsonb_agg(w order by w) from unnest(v_weeks) w), '[]'::jsonb),
      'windowStart', p_manifest->>'windowStart',
      'targetWeek', v_target_week,
      'snapshotWeek', p_manifest->>'currentWeek'
    ),
    'settingsVersion', v_settings_ver,
    'termVersion', v_term_ver,
    'academicVersion', (select r->'version' from jsonb_array_elements(v_rows) r
      where r->>'kind'='academic' and r->>'id'='current' and not (r->>'deleted')::boolean),
    'subjects', v_subjects,
    'createdTaskIds', to_jsonb(v_created),
    'directTasks', v_direct,
    'mergeSources', (select coalesce(jsonb_object_agg(key,value),'{}'::jsonb)
      from jsonb_each(p_manifest->'mergeSources') where v_direct ? (value->>'target')),
    'groups', v_groups,
    'budgets', v_budgets,
    'weekLoads', (select coalesce(jsonb_object_agg(key,value),'{}'::jsonb)
      from jsonb_each(p_manifest->'weekLoads') where key=any(v_weeks)),
    'exams', v_exams,
    'assessments', v_assessments,
    'results', v_results,
    'linkedSessions', (select coalesce(jsonb_object_agg(r->>'id',r->'version'),'{}'::jsonb)
      from jsonb_array_elements(v_rows) r where r->>'kind'='sessions' and not (r->>'deleted')::boolean
        and r->>'id' in (select value from jsonb_each_text(p_manifest->'resultSessionIds') where v_results ? key)),
    'adjustments', v_adjustments
  );
end;
$$;
revoke all on function desk_private.dot_crop_read_set(jsonb, jsonb) from public, anon, authenticated;

create function desk_private.dot_merge_sources(p_uid uuid, targets jsonb) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_object_agg(e.id,jsonb_build_object('target',e.payload->>'mergedInto','version',e.version)),'{}'::jsonb)
  from public.desk_entities e where e.user_id=p_uid and e.kind='prepTasks' and not e.deleted
    and e.payload->>'disposition'='merged' and targets ? (e.payload->>'mergedInto')
$$;
revoke all on function desk_private.dot_merge_sources(uuid,jsonb) from public, anon, authenticated;

create function desk_private.dot_check_read_set(
  p_uid uuid,
  p_term_id text,
  p_read_set jsonb
) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_conflicts jsonb := '[]'::jsonb;
  v_live_ver bigint;
  v_kv record;
  v_grp jsonb;
  v_live_ids jsonb;
  v_live_vers jsonb;
  v_live_map jsonb;
  v_courses text[];
  v_term_courses text[];
  v_cid text;
  v_term_doc jsonb;
  v_plan_start date;
  v_plan_end date;
  v_snap_week date := (p_read_set#>>'{scope,snapshotWeek}')::date;
  v_window_start date := (p_read_set#>>'{scope,windowStart}')::date;
  v_target_week date := (p_read_set#>>'{scope,targetWeek}')::date;
begin
  select e.version into v_live_ver from public.desk_entities e
    where e.user_id = p_uid and e.kind = 'settings' and e.id = 'current' and not e.deleted;
  if v_live_ver is distinct from (p_read_set->>'settingsVersion')::bigint then
    v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
      'path', 'settings', 'reason', '学习工作台设置或规划时区已变化。'));
  end if;

  select e.version, e.payload into v_live_ver, v_term_doc from public.desk_entities e
    where e.user_id = p_uid and e.kind = 'terms' and e.id = p_term_id and not e.deleted;
  if v_live_ver is distinct from (p_read_set->>'termVersion')::bigint then
    v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
      'path', 'academic.term', 'reason', '学期配置、课程权重或归档状态已变化。'));
  end if;

  select e.version into v_live_ver from public.desk_entities e
    where e.user_id=p_uid and e.kind='academic' and e.id='current' and not e.deleted;
  if v_live_ver is distinct from (p_read_set->>'academicVersion')::bigint then
    v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
      'path','academic.current','reason','学业配置已改变。'));
  end if;

  for v_kv in select key, (value#>>'{}')::bigint as ver from jsonb_each(coalesce(p_read_set->'subjects', '{}'::jsonb)) loop
    select e.version into v_live_ver from public.desk_entities e
      where e.user_id = p_uid and e.kind = 'subjects' and e.id = v_kv.key and not e.deleted;
    if v_live_ver is distinct from v_kv.ver then
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
        'path', 'academic.courses.' || v_kv.key, 'reason', format('课程 "%s" 配置或归档状态已变化。', v_kv.key)));
    end if;
  end loop;

  for v_cid in select jsonb_array_elements_text(coalesce(p_read_set->'createdTaskIds', '[]'::jsonb)) loop
    if exists (
      select 1 from public.desk_entities e
      where e.user_id = p_uid and e.kind = 'prepTasks' and lower(e.id) = lower(v_cid)
    ) then
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
        'path', 'prep.tasks.' || v_cid, 'reason', format('新建任务标识 "%s" 在数据库中已存在（含墓碑）。', v_cid)));
    end if;
  end loop;

  for v_kv in select key, (value#>>'{}')::bigint as ver from jsonb_each(coalesce(p_read_set->'directTasks', '{}'::jsonb)) loop
    select e.version into v_live_ver from public.desk_entities e
      where e.user_id = p_uid and e.kind = 'prepTasks' and e.id = v_kv.key and not e.deleted;
    if v_live_ver is distinct from v_kv.ver then
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
        'path', 'prep.tasks.' || v_kv.key, 'reason', format('任务 "%s" 在基线快照后已被修改、完成或处置。', v_kv.key)));
    end if;
  end loop;

  v_live_map := desk_private.dot_merge_sources(p_uid,p_read_set->'directTasks');
  for v_cid in select k from jsonb_object_keys(v_live_map || (p_read_set->'mergeSources')) k
    where v_live_map->k is distinct from p_read_set->'mergeSources'->k loop
    v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
      'path','prep.tasks.' || v_cid,'reason','任务合并关系已改变。'));
  end loop;

  for v_grp in select value from jsonb_array_elements(coalesce(p_read_set->'groups', '[]'::jsonb)) loop
    select coalesce(jsonb_agg(e.id order by (e.payload->>'position')::numeric, e.id), '[]'::jsonb),
      coalesce(jsonb_object_agg(e.id, e.version), '{}'::jsonb)
    into v_live_ids, v_live_vers
    from public.desk_entities e
    where e.user_id = p_uid and e.kind = 'prepTasks' and not e.deleted
      and e.payload->>'termId' = p_term_id
      and e.payload->>'courseId' = v_grp->>'courseId'
      and e.payload->>'week' = v_grp->>'week'
      and coalesce(e.payload->>'disposition', 'active') = 'active';

    if v_live_ids is distinct from (v_grp->'taskIds') or v_live_vers is distinct from (v_grp->'memberVersions') then
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
        'path', format('prep.groups.%s.%s', v_grp->>'courseId', v_grp->>'week'),
        'reason', format('任务组（%s · %s）成员或任务状态已变化。', v_grp->>'courseId', v_grp->>'week')));
    end if;
  end loop;

  for v_kv in select key, value from jsonb_each(coalesce(p_read_set->'budgets', '{}'::jsonb)) loop
    select e.version into v_live_ver from public.desk_entities e
      where e.user_id = p_uid and e.kind = 'plans' and e.id = v_kv.key and not e.deleted;
    if to_jsonb(v_live_ver) is distinct from v_kv.value
      and not (v_live_ver is null and v_kv.value = 'null'::jsonb) then
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
        'path', format('study.weeks.%s.budget', v_kv.key),
        'reason', format('周次 %s 的已保存学习预算已变化。', v_kv.key)));
    end if;
  end loop;

  v_courses := array(select jsonb_array_elements_text(coalesce(p_read_set#>'{scope,courses}', '[]'::jsonb)));
  v_live_map := desk_private.dot_week_loads(p_uid,p_term_id,
    array(select jsonb_array_elements_text(p_read_set#>'{scope,weeks}')));
  if v_live_map is distinct from p_read_set->'weekLoads' then
    v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
      'path','prep.weekLoads','reason','关联周的待办任务数或估时已改变。'));
  end if;
  v_term_courses := array(select jsonb_array_elements_text(coalesce(p_read_set#>'{scope,termCourses}', '[]'::jsonb)));

  select coalesce(jsonb_object_agg(e.id, e.version), '{}'::jsonb)
  into v_live_map
  from public.desk_entities e
  where e.user_id = p_uid and e.kind = 'exams' and not e.deleted
    and ((e.payload->>'subjectId') = any(v_courses) or (e.payload->>'subjectId') = any(v_term_courses));
  if v_live_map is distinct from coalesce(p_read_set->'exams', '{}'::jsonb) then
    v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
      'path', 'academic.schedule', 'reason', '相关课程的正式考试安排已变化。'));
  end if;

  select coalesce(jsonb_object_agg(e.id, e.version), '{}'::jsonb)
  into v_live_map
  from public.desk_entities e
  where e.user_id = p_uid and e.kind = 'assessments' and not e.deleted
    and e.payload->>'termId' = p_term_id;
  if v_live_map is distinct from coalesce(p_read_set->'assessments', '{}'::jsonb) then
    v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
      'path', 'academic.assessments', 'reason', '学期考核或截止安排已变化。'));
  end if;

  select coalesce(jsonb_object_agg(e.id, e.version), '{}'::jsonb)
  into v_live_map
  from public.desk_entities e
  where e.user_id = p_uid and e.kind = 'results' and not e.deleted
    and e.payload->>'termId' = p_term_id
    and (e.payload->>'subjectId') = any(v_courses);
  if v_live_map is distinct from coalesce(p_read_set->'results', '{}'::jsonb) then
    v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
      'path', 'academic.results', 'reason', '受影响课程的学业成果证据已变化。'));
  end if;

  for v_kv in select key,value from jsonb_each(p_read_set->'linkedSessions') loop
    select e.version into v_live_ver from public.desk_entities e
      where e.user_id=p_uid and e.kind='sessions' and e.id=v_kv.key and not e.deleted;
    if to_jsonb(v_live_ver) is distinct from v_kv.value then
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
        'path','study.sessions.' || v_kv.key,'reason','成果引用的学习记录已改变。'));
    end if;
  end loop;

  v_plan_start := v_window_start;
  v_plan_end := greatest(v_snap_week + 7, v_target_week);
  if v_term_doc is not null then
    begin
      v_plan_start := greatest(v_snap_week - 3650,
        least(v_plan_start, date_trunc('week', (v_term_doc->>'from')::date::timestamp)::date));
      v_plan_end := least(v_snap_week + 3650,
        greatest(v_plan_end, date_trunc('week', (v_term_doc->>'through')::date::timestamp)::date));
    exception when others then
      null;
    end;
  end if;
  select coalesce(jsonb_object_agg(e.id, e.version), '{}'::jsonb)
  into v_live_map
  from public.desk_entities e
  where e.user_id = p_uid and e.kind = 'adjustments' and not e.deleted
    and e.payload#>>'{proposal,termId}' = p_term_id
    and (e.payload#>>'{proposal,week}' between v_plan_start::text and v_plan_end::text
      or e.payload#>>'{proposal,week}' = v_target_week::text);
  if v_live_map is distinct from coalesce(p_read_set->'adjustments', '{}'::jsonb) then
    v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
      'path', 'academic.adjustments', 'reason', '学期学科权重调整记录已变化。'));
  end if;

  return v_conflicts;
end;
$$;
revoke all on function desk_private.dot_check_read_set(uuid, text, jsonb) from public, anon, authenticated;

-- Simulate all 6 whitelisted operations on live desk_entities and compute
-- canonical effects, normalized changes, item-by-item preview, and load feasibility.
create function desk_private.dot_simulate_proposal(
  p_uid uuid,
  p_request jsonb,
  p_snapshot_id uuid,
  p_classify_week date,
  p_exec_week date,
  p_as_of timestamptz,
  p_zone text,
  p_recorded_school jsonb default null
) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_term_id text := p_request->>'termId';
  v_target_week date := (p_request->>'targetWeek')::date;
  v_term_doc jsonb;
  v_initial_tasks jsonb;
  v_tasks jsonb;
  v_existing_versions jsonb;
  v_existing_ordinals jsonb;
  v_next_ordinal integer;
  v_op jsonb;
  v_idx integer := 0;
  v_action text;
  v_tid text;
  v_target_id text;
  v_cur jsonb;
  v_dst jsonb;
  v_before jsonb;
  v_candidate jsonb;
  v_tail bigint;
  v_src_week text;
  v_group_key text;
  v_substantive jsonb := '{}'::jsonb;
  v_reorder_reasons jsonb := '{}'::jsonb;
  v_reordered_groups text[] := '{}';
  v_reordered_tasks text[] := '{}';
  v_courses text[] := '{}';
  v_weeks text[] := '{}';
  v_touched_groups jsonb := '[]'::jsonb;
  v_items jsonb := '[]'::jsonb;
  v_risks jsonb := '[]'::jsonb;
  v_unknowns jsonb := jsonb_build_array('知识前置依赖与考点权重未由网站建模，需结合课程资料与成绩证据人工复核。');
  v_movable_ids text[];
  v_req_ids text[];
  v_colliding text[];
  v_slots bigint[];
  v_before_list jsonb;
  v_after_list jsonb;
  v_slot_idx integer;
  v_effects_list jsonb := '[]'::jsonb;
  v_changes jsonb := '[]'::jsonb;
  v_group_orders jsonb := '[]'::jsonb;
  v_load jsonb := '[]'::jsonb;
  v_unchanged_count integer := 0;
  v_clock_day date := (p_as_of at time zone p_zone)::date;
  v_kv record;
  v_pair record;
  v_w text;
  v_c text;
  v_plan_doc jsonb;
  v_school_budget integer;
  v_rec_school integer;
  v_school_rem integer;
  v_targets jsonb;
  v_w_before_est integer;
  v_w_before_unest integer;
  v_w_before_cnt integer;
  v_w_after_est integer;
  v_w_after_unest integer;
  v_w_after_cnt integer;
  v_w_status text;
  v_w_excess integer;
  v_w_reasons jsonb;
  v_c_loads jsonb;
  v_c_before_est integer;
  v_c_before_unest integer;
  v_c_before_cnt integer;
  v_c_after_est integer;
  v_c_after_unest integer;
  v_c_after_cnt integer;
  v_c_after_ids jsonb;
  v_c_weight double precision;
  v_c_budget integer;
  v_c_rec integer;
  v_c_rem integer;
  v_c_status text;
  v_c_excess integer;
  v_c_reasons jsonb;
  v_past_exam record;
  v_uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
begin
  if v_target_week < p_exec_week then
    raise exception '提案目标周（%）早于当前周（%），请刷新并新建提案。', v_target_week, p_exec_week
      using errcode = '40001', detail = '$.targetWeek';
  end if;
  select e.payload into v_term_doc from public.desk_entities e
    where e.user_id = p_uid and e.kind = 'terms' and e.id = v_term_id and not e.deleted;
  if not found then
    raise exception '提案引用的学期 "%" 不存在。', v_term_id
      using errcode = '22023', detail = '$.termId';
  end if;

  select coalesce(jsonb_object_agg(e.id, desk_private.dot_canonical_task(e.payload)), '{}'::jsonb),
    coalesce(jsonb_object_agg(e.id, e.version), '{}'::jsonb),
    coalesce(jsonb_object_agg(e.id, e.ordinal), '{}'::jsonb)
  into v_initial_tasks, v_existing_versions, v_existing_ordinals
  from public.desk_entities e
  where e.user_id = p_uid and e.kind = 'prepTasks' and not e.deleted and e.payload->>'termId' = v_term_id;

  select coalesce(max(e.ordinal), -1) + 1 into v_next_ordinal
  from public.desk_entities e where e.user_id = p_uid and e.kind = 'prepTasks';

  v_tasks := v_initial_tasks;

  for v_op in select value from jsonb_array_elements(p_request->'operations') loop
    v_action := v_op->>'action';

    case v_action
      when 'create' then
        v_tid := v_op->>'taskId';
        if exists (
          select 1 from public.desk_entities e
          where e.user_id = p_uid and e.kind = 'prepTasks' and lower(e.id) = lower(v_tid)
        ) or exists (
          select 1 from jsonb_object_keys(v_tasks) k where lower(k) = lower(v_tid)
        ) then
          raise exception '新建任务 UUID "%" 已存在（含墓碑），请使用新 UUID。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        if v_substantive ? v_tid then
          raise exception '同一提案不能对任务 "%" 执行多次实质操作。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        if (v_op->>'week')::date < p_exec_week then
          raise exception '新建任务目标周（%）早于当前周（%），请刷新并新建提案。', v_op->>'week', p_exec_week
            using errcode = '40001', detail = format('$.operations[%s].week', v_idx);
        end if;
        perform desk_private.prep_require_target(
          p_uid,
          jsonb_build_object('termId', v_term_id, 'courseId', v_op->>'courseId', 'week', v_op->>'week'),
          p_exec_week
        );
        select coalesce(max((val->>'position')::bigint), -1) into v_tail
        from jsonb_each(v_tasks) t(k, val)
        where val->>'courseId' = v_op->>'courseId'
          and val->>'week' = v_op->>'week'
          and val->>'disposition' = 'active';

        v_candidate := jsonb_build_object(
          'id', v_tid,
          'courseId', v_op->>'courseId',
          'termId', v_term_id,
          'week', v_op->>'week',
          'originalWeek', v_op->>'week',
          'originBasis', 'created',
          'title', v_op->>'title',
          'notes', coalesce(v_op->>'notes', ''),
          'done', false,
          'position', v_tail + 1,
          'disposition', 'active'
        );
        if v_op ? 'estimateMinutes' then
          v_candidate := v_candidate || jsonb_build_object('estimateMinutes', (v_op->>'estimateMinutes')::numeric::int);
        end if;
        if not desk_private.valid_prep_payload('prepTasks', v_tid, v_candidate) then
          raise exception '新建任务负载无效: %', v_tid
            using errcode = '22023', detail = format('$.operations[%s]', v_idx);
        end if;
        v_tasks := jsonb_set(v_tasks, array[v_tid], v_candidate, true);
        v_substantive := v_substantive || jsonb_build_object(
          v_tid, jsonb_build_object('action', 'create', 'reason', v_op->>'reason', 'index', v_idx));
        if not ((v_op->>'courseId') = any(v_courses)) then v_courses := array_append(v_courses, v_op->>'courseId'); end if;
        if not ((v_op->>'week') = any(v_weeks)) then v_weeks := array_append(v_weeks, v_op->>'week'); end if;
        v_touched_groups := v_touched_groups || jsonb_build_array(jsonb_build_object('courseId', v_op->>'courseId', 'week', v_op->>'week'));

        select title, day into v_past_exam from (
          select ex.payload->>'name' as title, ex.payload->>'day' as day
          from public.desk_entities ex
          where ex.user_id = p_uid and ex.kind = 'exams' and not ex.deleted
            and ex.payload->>'subjectId' = v_op->>'courseId'
            and ex.payload->>'status' <> 'cancelled'
            and (ex.payload->>'day') >= (v_term_doc->>'from') and (ex.payload->>'day') <= (v_term_doc->>'through')
            and (ex.payload->>'day') < (v_op->>'week')
          union all
          select a.payload->>'title' as title, a.payload->>'day' as day
          from public.desk_entities a
          where a.user_id = p_uid and a.kind = 'assessments' and not a.deleted
            and a.payload->>'termId' = v_term_id and coalesce(a.payload->>'examId','') = ''
            and a.payload->>'subjectId' = v_op->>'courseId'
            and a.payload->>'kind' = 'exam' and a.payload->>'status' <> 'cancelled'
            and coalesce(a.payload->>'day','') <> '' and (a.payload->>'day') < (v_op->>'week')
        ) exams_union
        order by day desc limit 1;
        if found then
          v_risks := v_risks || jsonb_build_array(format(
            '任务「%s」安排在周次 %s，晚于考试「%s」（%s），请核对调整理由。',
            v_op->>'title', v_op->>'week', v_past_exam.title, v_past_exam.day));
        end if;

        v_items := v_items || jsonb_build_array(jsonb_build_object(
          'index', v_idx, 'action', 'create', 'reason', v_op->>'reason',
          'courseId', v_op->>'courseId', 'week', v_op->>'week',
          'fromWeek', null, 'toWeek', v_op->>'week',
          'classification', null, 'effectiveWeek', v_op->>'week',
          'taskIds', jsonb_build_array(v_tid), 'targetTaskId', null,
          'before', '[]'::jsonb, 'after', jsonb_build_array(v_candidate)
        ));

      when 'reschedule' then
        v_tid := v_op->>'taskId';
        if not (v_tasks ? v_tid) and v_tid ~* v_uuid_re then
          select coalesce((select k from jsonb_object_keys(v_tasks) k where lower(k) = lower(v_tid) order by k limit 1), v_tid) into v_tid;
        end if;
        if v_substantive ? v_tid then
          raise exception '同一提案不能对任务 "%" 执行多次实质操作。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        if v_tid = any(v_reordered_tasks) then
          raise exception '任务 "%" 已在前序 reorder 中重排，不能在其后再改期。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        v_cur := v_tasks->v_tid;
        if v_cur is null then
          raise exception '当前学期中不存在任务 "%"。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        if v_cur->>'disposition' <> 'active' or (v_cur->>'done')::boolean then
          raise exception '任务 "%" 已完成或处于终态，不能改期。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        if v_op->>'targetWeek' = v_cur->>'week' then
          raise exception 'reschedule 的目标周必须与原执行周不同。'
            using errcode = '22023', detail = format('$.operations[%s].targetWeek', v_idx);
        end if;
        if (v_op->>'targetWeek')::date < p_exec_week then
          raise exception '改期目标周（%）早于当前周（%），请刷新并新建提案。', v_op->>'targetWeek', p_exec_week
            using errcode = '40001', detail = format('$.operations[%s].targetWeek', v_idx);
        end if;
        perform desk_private.prep_require_target(
          p_uid,
          jsonb_build_object('termId', v_term_id, 'courseId', v_cur->>'courseId', 'week', v_op->>'targetWeek'),
          p_exec_week
        );
        v_before := v_cur;
        v_src_week := v_cur->>'week';
        select coalesce(max((val->>'position')::bigint), -1) into v_tail
        from jsonb_each(v_tasks) t(k, val)
        where val->>'courseId' = v_cur->>'courseId'
          and val->>'week' = v_op->>'targetWeek'
          and val->>'disposition' = 'active';
        v_candidate := v_cur || jsonb_build_object('week', v_op->>'targetWeek', 'position', v_tail + 1);
        v_tasks := jsonb_set(v_tasks, array[v_tid], v_candidate, true);
        v_substantive := v_substantive || jsonb_build_object(
          v_tid, jsonb_build_object('action', 'reschedule', 'reason', v_op->>'reason', 'index', v_idx));
        if not ((v_cur->>'courseId') = any(v_courses)) then v_courses := array_append(v_courses, v_cur->>'courseId'); end if;
        if not (v_src_week = any(v_weeks)) then v_weeks := array_append(v_weeks, v_src_week); end if;
        if not ((v_op->>'targetWeek') = any(v_weeks)) then v_weeks := array_append(v_weeks, v_op->>'targetWeek'); end if;
        v_touched_groups := v_touched_groups
          || jsonb_build_array(jsonb_build_object('courseId', v_cur->>'courseId', 'week', v_src_week))
          || jsonb_build_array(jsonb_build_object('courseId', v_cur->>'courseId', 'week', v_op->>'targetWeek'));

        select title, day into v_past_exam from (
          select ex.payload->>'name' as title, ex.payload->>'day' as day
          from public.desk_entities ex
          where ex.user_id = p_uid and ex.kind = 'exams' and not ex.deleted
            and ex.payload->>'subjectId' = v_cur->>'courseId'
            and ex.payload->>'status' <> 'cancelled'
            and (ex.payload->>'day') >= (v_term_doc->>'from') and (ex.payload->>'day') <= (v_term_doc->>'through')
            and (ex.payload->>'day') < (v_op->>'targetWeek')
          union all
          select a.payload->>'title' as title, a.payload->>'day' as day
          from public.desk_entities a
          where a.user_id = p_uid and a.kind = 'assessments' and not a.deleted
            and a.payload->>'termId' = v_term_id and coalesce(a.payload->>'examId','') = ''
            and a.payload->>'subjectId' = v_cur->>'courseId'
            and a.payload->>'kind' = 'exam' and a.payload->>'status' <> 'cancelled'
            and coalesce(a.payload->>'day','') <> '' and (a.payload->>'day') < (v_op->>'targetWeek')
        ) exams_union
        order by day desc limit 1;
        if found then
          v_risks := v_risks || jsonb_build_array(format(
            '任务「%s」安排在周次 %s，晚于考试「%s」（%s），请核对调整理由。',
            v_candidate->>'title', v_op->>'targetWeek', v_past_exam.title, v_past_exam.day));
        end if;

        v_items := v_items || jsonb_build_array(jsonb_build_object(
          'index', v_idx, 'action', 'reschedule', 'reason', v_op->>'reason',
          'courseId', v_cur->>'courseId', 'week', v_op->>'targetWeek',
          'fromWeek', v_src_week, 'toWeek', v_op->>'targetWeek',
          'classification', case when v_src_week::date < p_classify_week then 'carryover' else 'defer' end,
          'effectiveWeek', v_op->>'targetWeek',
          'taskIds', jsonb_build_array(v_tid), 'targetTaskId', null,
          'before', jsonb_build_array(v_before), 'after', jsonb_build_array(v_candidate)
        ));

      when 'edit' then
        v_tid := v_op->>'taskId';
        if not (v_tasks ? v_tid) and v_tid ~* v_uuid_re then
          select coalesce((select k from jsonb_object_keys(v_tasks) k where lower(k) = lower(v_tid) order by k limit 1), v_tid) into v_tid;
        end if;
        if v_substantive ? v_tid then
          raise exception '同一提案不能对任务 "%" 执行多次实质操作。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        v_cur := v_tasks->v_tid;
        if v_cur is null then
          raise exception '当前学期中不存在任务 "%"。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        if v_cur->>'disposition' <> 'active' or (v_cur->>'done')::boolean then
          raise exception '任务 "%" 已完成或处于终态，禁止编辑。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        v_before := v_cur;
        v_candidate := v_cur;
        if (v_op->'fields') ? 'title' then
          v_candidate := v_candidate || jsonb_build_object('title', v_op#>>'{fields,title}');
        end if;
        if (v_op->'fields') ? 'notes' then
          v_candidate := v_candidate || jsonb_build_object('notes', v_op#>>'{fields,notes}');
        end if;
        if (v_op->'fields') ? 'estimateMinutes' then
          if v_op#>'{fields,estimateMinutes}' = 'null'::jsonb then
            v_candidate := v_candidate - 'estimateMinutes';
          else
            v_candidate := v_candidate || jsonb_build_object('estimateMinutes', (v_op#>>'{fields,estimateMinutes}')::int);
          end if;
        end if;
        if v_candidate = v_before then
          raise exception '任务 "%" 的编辑未产生任何字段变更。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].fields', v_idx);
        end if;
        if not desk_private.valid_prep_payload('prepTasks', v_tid, v_candidate) then
          raise exception '编辑后的任务负载无效: %', v_tid
            using errcode = '22023', detail = format('$.operations[%s]', v_idx);
        end if;
        v_tasks := jsonb_set(v_tasks, array[v_tid], v_candidate, true);
        v_substantive := v_substantive || jsonb_build_object(
          v_tid, jsonb_build_object('action', 'edit', 'reason', v_op->>'reason', 'index', v_idx));
        if not ((v_candidate->>'courseId') = any(v_courses)) then v_courses := array_append(v_courses, v_candidate->>'courseId'); end if;
        if not ((v_candidate->>'week') = any(v_weeks)) then v_weeks := array_append(v_weeks, v_candidate->>'week'); end if;
        v_touched_groups := v_touched_groups || jsonb_build_array(jsonb_build_object('courseId', v_candidate->>'courseId', 'week', v_candidate->>'week'));
        v_items := v_items || jsonb_build_array(jsonb_build_object(
          'index', v_idx, 'action', 'edit', 'reason', v_op->>'reason',
          'courseId', v_candidate->>'courseId', 'week', v_candidate->>'week',
          'fromWeek', v_candidate->>'week', 'toWeek', v_candidate->>'week',
          'classification', null, 'effectiveWeek', v_candidate->>'week',
          'taskIds', jsonb_build_array(v_tid), 'targetTaskId', null,
          'before', jsonb_build_array(v_before), 'after', jsonb_build_array(v_candidate)
        ));

      when 'merge' then
        v_tid := v_op->>'taskId';
        if not (v_tasks ? v_tid) and v_tid ~* v_uuid_re then
          select coalesce((select k from jsonb_object_keys(v_tasks) k where lower(k) = lower(v_tid) order by k limit 1), v_tid) into v_tid;
        end if;
        v_target_id := v_op->>'targetTaskId';
        if not (v_tasks ? v_target_id) and v_target_id ~* v_uuid_re then
          select coalesce((select k from jsonb_object_keys(v_tasks) k where lower(k) = lower(v_target_id) order by k limit 1), v_target_id) into v_target_id;
        end if;
        if v_substantive ? v_tid then
          raise exception '同一提案不能对任务 "%" 执行多次实质操作。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        if v_tid = any(v_reordered_tasks) then
          raise exception '任务 "%" 已在前序 reorder 中重排，不能在其后再合并。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        v_cur := v_tasks->v_tid;
        v_dst := v_tasks->v_target_id;
        if v_cur is null then
          raise exception '合并来源任务 "%" 不存在。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        if v_dst is null then
          raise exception '合并目标任务 "%" 不存在。', v_target_id
            using errcode = '22023', detail = format('$.operations[%s].targetTaskId', v_idx);
        end if;
        if v_cur->>'courseId' <> v_dst->>'courseId' then
          raise exception '合并仅限同一课程任务（% vs %）。', v_cur->>'courseId', v_dst->>'courseId'
            using errcode = '22023', detail = format('$.operations[%s].targetTaskId', v_idx);
        end if;
        if v_cur->>'disposition' <> 'active' or (v_cur->>'done')::boolean
          or v_dst->>'disposition' <> 'active' or (v_dst->>'done')::boolean then
          raise exception '合并来源与目标均须为活动且未完成任务。'
            using errcode = '22023', detail = format('$.operations[%s]', v_idx);
        end if;
        if exists (
          select 1 from jsonb_each(v_tasks) t(k, val)
          where val->>'disposition' = 'merged' and val->>'mergedInto' = v_tid
        ) or exists (
          select 1 from public.desk_entities e
          where e.user_id = p_uid and e.kind = 'prepTasks' and not e.deleted
            and e.payload->>'termId' <> v_term_id
            and e.payload->>'disposition' = 'merged' and e.payload->>'mergedInto' = v_tid
        ) then
          raise exception '任务 "%" 已有有效合并来源指向，不能再次合并终态化。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        v_before := v_cur;
        v_candidate := v_cur || jsonb_build_object(
          'disposition', 'merged', 'reason', v_op->>'reason', 'mergedInto', v_target_id);
        v_tasks := jsonb_set(v_tasks, array[v_tid], v_candidate, true);
        v_substantive := v_substantive || jsonb_build_object(
          v_tid, jsonb_build_object('action', 'merge', 'reason', v_op->>'reason', 'index', v_idx));
        if not ((v_cur->>'courseId') = any(v_courses)) then v_courses := array_append(v_courses, v_cur->>'courseId'); end if;
        if not ((v_cur->>'week') = any(v_weeks)) then v_weeks := array_append(v_weeks, v_cur->>'week'); end if;
        if not ((v_dst->>'week') = any(v_weeks)) then v_weeks := array_append(v_weeks, v_dst->>'week'); end if;
        v_touched_groups := v_touched_groups
          || jsonb_build_array(jsonb_build_object('courseId', v_cur->>'courseId', 'week', v_cur->>'week'))
          || jsonb_build_array(jsonb_build_object('courseId', v_dst->>'courseId', 'week', v_dst->>'week'));
        v_items := v_items || jsonb_build_array(jsonb_build_object(
          'index', v_idx, 'action', 'merge', 'reason', v_op->>'reason',
          'courseId', v_cur->>'courseId', 'week', v_cur->>'week',
          'fromWeek', v_cur->>'week', 'toWeek', v_dst->>'week',
          'classification', null, 'effectiveWeek', null,
          'taskIds', jsonb_build_array(v_tid), 'targetTaskId', v_target_id,
          'before', jsonb_build_array(v_before), 'after', jsonb_build_array(v_candidate)
        ));

      when 'archive' then
        v_tid := v_op->>'taskId';
        if not (v_tasks ? v_tid) and v_tid ~* v_uuid_re then
          select coalesce((select k from jsonb_object_keys(v_tasks) k where lower(k) = lower(v_tid) order by k limit 1), v_tid) into v_tid;
        end if;
        if v_substantive ? v_tid then
          raise exception '同一提案不能对任务 "%" 执行多次实质操作。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        if v_tid = any(v_reordered_tasks) then
          raise exception '任务 "%" 已在前序 reorder 中重排，不能在其后再归档。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        v_cur := v_tasks->v_tid;
        if v_cur is null then
          raise exception '归档目标任务 "%" 不存在。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        if v_cur->>'disposition' <> 'active' or (v_cur->>'done')::boolean then
          raise exception '任务 "%" 已完成或处于终态，不能归档。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        if exists (
          select 1 from jsonb_each(v_tasks) t(k, val)
          where val->>'disposition' = 'merged' and val->>'mergedInto' = v_tid
        ) or exists (
          select 1 from public.desk_entities e
          where e.user_id = p_uid and e.kind = 'prepTasks' and not e.deleted
            and e.payload->>'termId' <> v_term_id
            and e.payload->>'disposition' = 'merged' and e.payload->>'mergedInto' = v_tid
        ) then
          raise exception '任务 "%" 已有有效合并来源指向，不能归档。', v_tid
            using errcode = '22023', detail = format('$.operations[%s].taskId', v_idx);
        end if;
        v_before := v_cur;
        v_candidate := (v_cur - 'mergedInto') || jsonb_build_object(
          'disposition', 'archived', 'reason', v_op->>'reason');
        v_tasks := jsonb_set(v_tasks, array[v_tid], v_candidate, true);
        v_substantive := v_substantive || jsonb_build_object(
          v_tid, jsonb_build_object('action', 'archive', 'reason', v_op->>'reason', 'index', v_idx));
        if not ((v_cur->>'courseId') = any(v_courses)) then v_courses := array_append(v_courses, v_cur->>'courseId'); end if;
        if not ((v_cur->>'week') = any(v_weeks)) then v_weeks := array_append(v_weeks, v_cur->>'week'); end if;
        v_touched_groups := v_touched_groups || jsonb_build_array(jsonb_build_object('courseId', v_cur->>'courseId', 'week', v_cur->>'week'));
        v_items := v_items || jsonb_build_array(jsonb_build_object(
          'index', v_idx, 'action', 'archive', 'reason', v_op->>'reason',
          'courseId', v_cur->>'courseId', 'week', v_cur->>'week',
          'fromWeek', v_cur->>'week', 'toWeek', null,
          'classification', null, 'effectiveWeek', null,
          'taskIds', jsonb_build_array(v_tid), 'targetTaskId', null,
          'before', jsonb_build_array(v_before), 'after', jsonb_build_array(v_candidate)
        ));

      when 'reorder' then
        v_group_key := (v_op->>'courseId') || '/' || (v_op->>'week');
        if v_group_key = any(v_reordered_groups) then
          raise exception '同一提案不能对组（%）重复执行 reorder。', v_group_key
            using errcode = '22023', detail = format('$.operations[%s]', v_idx);
        end if;
        if not exists (
          select 1 from public.desk_entities s
          where s.user_id = p_uid and s.kind = 'subjects' and not s.deleted
            and s.id = v_op->>'courseId' and s.payload->>'track' = 'school'
        ) then
          raise exception '课程 "%" 不是有效的校内课程。', v_op->>'courseId'
            using errcode = '22023', detail = format('$.operations[%s].courseId', v_idx);
        end if;

        select coalesce(array_agg(val->>'id' order by (val->>'position')::bigint, val->>'id'), '{}'),
          coalesce(array_agg((val->>'position')::bigint order by (val->>'position')::bigint, val->>'id'), '{}'),
          coalesce(jsonb_agg(val order by (val->>'position')::bigint, val->>'id'), '[]'::jsonb)
        into v_movable_ids, v_slots, v_before_list
        from jsonb_each(v_tasks) t(k, val)
        where val->>'courseId' = v_op->>'courseId'
          and val->>'week' = v_op->>'week'
          and val->>'disposition' = 'active'
          and not (val->>'done')::boolean;

        v_req_ids := array(
          select case
            when v_tasks ? raw_tid then raw_tid
            when raw_tid ~* v_uuid_re then coalesce((select k from jsonb_object_keys(v_tasks) k where lower(k) = lower(raw_tid) order by k limit 1), raw_tid)
            else raw_tid
          end
          from jsonb_array_elements_text(v_op->'taskIds') with ordinality as elem(raw_tid, ord)
          order by elem.ord
        );
        if cardinality(v_req_ids) <> cardinality(v_movable_ids)
          or exists (select 1 from unnest(v_req_ids) r where not (r = any(v_movable_ids)))
          or exists (select 1 from unnest(v_movable_ids) m where not (m = any(v_req_ids))) then
          raise exception 'reorder（% · %）必须等于模拟后全部活动未完成项。', v_op->>'courseId', v_op->>'week'
            using errcode = '22023', detail = format('$.operations[%s].taskIds', v_idx);
        end if;

        select coalesce(array_agg(distinct a.val->>'id' order by a.val->>'id'), '{}')
        into v_colliding
        from jsonb_each(v_tasks) a(k, val)
        where a.val->>'courseId' = v_op->>'courseId'
          and a.val->>'week' = v_op->>'week'
          and a.val->>'disposition' = 'active'
          and exists (
            select 1 from jsonb_each(v_tasks) b(k2, val2)
            where b.val2->>'courseId' = v_op->>'courseId'
              and b.val2->>'week' = v_op->>'week'
              and b.val2->>'disposition' = 'active'
              and b.val2->>'id' <> a.val->>'id'
              and (b.val2->>'position')::bigint = (a.val->>'position')::bigint
              and (not (a.val->>'done')::boolean or not (b.val2->>'done')::boolean)
          );
        if cardinality(v_colliding) > 0 then
          raise exception '排序组（% · %）存在重复或与已完成项冲突的 position（冲突任务 ID：%）。请先在备考中心执行「整理本周排序」，重新读取快照后再提交提案。',
            v_op->>'courseId', v_op->>'week', array_to_string(v_colliding, ', ')
            using errcode = '22023', detail = format('$.operations[%s].taskIds', v_idx);
        end if;

        if v_req_ids = v_movable_ids then
          raise exception '排序组（% · %）顺序未发生变化。', v_op->>'courseId', v_op->>'week'
            using errcode = '22023', detail = format('$.operations[%s].taskIds', v_idx);
        end if;

        v_after_list := '[]'::jsonb;
        for v_slot_idx in 1..cardinality(v_req_ids) loop
          v_tid := v_req_ids[v_slot_idx];
          v_candidate := (v_tasks->v_tid) || jsonb_build_object('position', v_slots[v_slot_idx]);
          v_tasks := jsonb_set(v_tasks, array[v_tid], v_candidate, true);
          v_reorder_reasons := v_reorder_reasons || jsonb_build_object(v_tid, v_op->>'reason');
          if not (v_tid = any(v_reordered_tasks)) then
            v_reordered_tasks := array_append(v_reordered_tasks, v_tid);
          end if;
          v_after_list := v_after_list || jsonb_build_array(v_candidate);
        end loop;
        v_reordered_groups := array_append(v_reordered_groups, v_group_key);
        if not ((v_op->>'courseId') = any(v_courses)) then v_courses := array_append(v_courses, v_op->>'courseId'); end if;
        if not ((v_op->>'week') = any(v_weeks)) then v_weeks := array_append(v_weeks, v_op->>'week'); end if;
        v_touched_groups := v_touched_groups || jsonb_build_array(jsonb_build_object('courseId', v_op->>'courseId', 'week', v_op->>'week'));
        v_items := v_items || jsonb_build_array(jsonb_build_object(
          'index', v_idx, 'action', 'reorder', 'reason', v_op->>'reason',
          'courseId', v_op->>'courseId', 'week', v_op->>'week',
          'fromWeek', v_op->>'week', 'toWeek', v_op->>'week',
          'classification', null, 'effectiveWeek', v_op->>'week',
          'taskIds', to_jsonb(v_req_ids), 'targetTaskId', null,
          'before', v_before_list, 'after', v_after_list
        ));
    end case;

    v_idx := v_idx + 1;
  end loop;

  -- Final graph validation: every merged task in term must point to an active task in same course/term,
  -- and any task newly merged in this batch must point to an incomplete active task.
  if exists (
    select 1 from jsonb_each(v_tasks) src(k, val)
    left join jsonb_each(v_tasks) dst(k2, val2) on dst.k2 = src.val->>'mergedInto'
    where src.val->>'disposition' = 'merged'
      and (dst.val2 is null
        or dst.val2->>'courseId' <> src.val->>'courseId'
        or dst.val2->>'disposition' <> 'active'
        or ((dst.val2->>'done')::boolean and (v_substantive#>>array[src.k, 'action']) = 'merge'))
  ) then
    raise exception '批末合并关系校验失败：合并目标已被终态化、不存在或已完成。'
      using errcode = '22023', detail = '$.operations';
  end if;

  for v_kv in select key, value from jsonb_each(v_tasks) order by key loop
    v_before := v_initial_tasks->v_kv.key;
    if v_before is not null and v_before = v_kv.value then
      v_unchanged_count := v_unchanged_count + 1;
      continue;
    end if;
    v_action := coalesce(v_substantive#>>array[v_kv.key, 'action'], 'reorder');
    v_effects_list := v_effects_list || jsonb_build_array(jsonb_build_object(
      'id', v_kv.key,
      'action', v_action,
      'reason', coalesce(v_substantive#>>array[v_kv.key, 'reason'], v_reorder_reasons->>v_kv.key, ''),
      'before', v_before,
      'after', v_kv.value
    ));
    if v_before is null then
      v_changes := v_changes || jsonb_build_array(jsonb_build_object(
        'kind', 'prepTasks',
        'id', v_kv.key,
        'expected', null,
        'ordinal', v_next_ordinal,
        'deleted', false,
        'payload', v_kv.value
      ));
      v_next_ordinal := v_next_ordinal + 1;
    else
      v_changes := v_changes || jsonb_build_array(jsonb_build_object(
        'kind', 'prepTasks',
        'id', v_kv.key,
        'expected', (v_existing_versions->>v_kv.key)::bigint,
        'ordinal', (v_existing_ordinals->>v_kv.key)::int,
        'deleted', false,
        'payload', v_kv.value
      ));
    end if;
  end loop;

  if jsonb_array_length(v_effects_list) = 0 then
    raise exception '提案未对任何备考任务产生实质变更。'
      using errcode = '22023', detail = '$.operations';
  end if;

  for v_pair in
    select distinct p->>'courseId' as course_id, p->>'week' as week
    from jsonb_array_elements(v_touched_groups) p
    order by 1, 2
  loop
    v_group_orders := v_group_orders || jsonb_build_array(jsonb_build_object(
      'courseId', v_pair.course_id,
      'week', v_pair.week,
      'beforeIds', coalesce((
        select jsonb_agg(val->>'id' order by (val->>'position')::bigint, val->>'id')
        from jsonb_each(v_initial_tasks) t(k, val)
        where val->>'courseId' = v_pair.course_id and val->>'week' = v_pair.week and val->>'disposition' = 'active'
      ), '[]'::jsonb),
      'afterIds', coalesce((
        select jsonb_agg(val->>'id' order by (val->>'position')::bigint, val->>'id')
        from jsonb_each(v_tasks) t(k, val)
        where val->>'courseId' = v_pair.course_id and val->>'week' = v_pair.week and val->>'disposition' = 'active'
      ), '[]'::jsonb)
    ));
  end loop;

  for v_w in select w from unnest(v_weeks) w order by w loop
    select e.payload into v_plan_doc from public.desk_entities e
      where e.user_id = p_uid and e.kind = 'plans' and e.id = v_w and not e.deleted;
    if found then
      v_school_budget := coalesce(
        case when jsonb_typeof(v_plan_doc->'manual') = 'array' then (v_plan_doc#>>'{manual,0}')::int end,
        (v_plan_doc#>>'{budget,targets,0}')::int
      );
    else
      v_school_budget := null;
    end if;

    if p_recorded_school is not null then
      select coalesce(sum(value::int),0) into v_rec_school
      from jsonb_each_text(coalesce(p_recorded_school->v_w,'{}'::jsonb));
    else
      select coalesce(sum((s.payload->>'minutes')::int), 0)::int into v_rec_school
      from public.desk_entities s
      join public.desk_entities sub on sub.user_id = s.user_id and sub.kind = 'subjects'
        and not sub.deleted and sub.id = s.payload->>'subjectId' and sub.payload->>'track' = 'school'
      where s.user_id = p_uid and s.kind = 'sessions' and not s.deleted
        and (s.payload->>'day')::date >= v_w::date
        and (s.payload->>'day')::date < (v_w::date + 7)
        and (s.payload->>'day')::date <= v_clock_day;
    end if;
    v_school_rem := case when v_school_budget is null then null else greatest(0, v_school_budget - v_rec_school) end;
    v_targets := desk_private.dot_course_targets(p_uid, v_term_doc, v_w::date, p_classify_week, p_as_of, p_zone);

    select coalesce(sum((val->>'estimateMinutes')::numeric::int) filter (where val ? 'estimateMinutes'), 0)::int,
      count(*) filter (where not (val ? 'estimateMinutes'))::int,
      count(*)::int
    into v_w_before_est, v_w_before_unest, v_w_before_cnt
    from jsonb_each(v_initial_tasks) t(k, val)
    where val->>'week' = v_w and val->>'disposition' = 'active' and not (val->>'done')::boolean;

    select coalesce(sum((val->>'estimateMinutes')::numeric::int) filter (where val ? 'estimateMinutes'), 0)::int,
      count(*) filter (where not (val ? 'estimateMinutes'))::int,
      count(*)::int
    into v_w_after_est, v_w_after_unest, v_w_after_cnt
    from jsonb_each(v_tasks) t(k, val)
    where val->>'week' = v_w and val->>'disposition' = 'active' and not (val->>'done')::boolean;

    v_w_reasons := '[]'::jsonb;
    if v_w::date < p_classify_week then
      v_w_status := 'historical';
      v_w_excess := null;
    else
      if v_school_budget is null then v_w_reasons := v_w_reasons || '["noSavedPlan"]'::jsonb; end if;
      if v_w_after_unest > 0 then v_w_reasons := v_w_reasons || '["missingEstimate"]'::jsonb; end if;
      if jsonb_array_length(v_w_reasons) > 0 then
        v_w_status := 'unverified';
        v_w_excess := null;
      elsif v_w_after_est > v_school_rem then
        v_w_status := 'over_budget';
        v_w_excess := v_w_after_est - v_school_rem;
        v_risks := v_risks || jsonb_build_array(format(
          '周次 %s 预计待执行负荷超出校内剩余预算 %s 分钟。', v_w, v_w_excess));
      else
        v_w_status := 'within_budget';
        v_w_excess := 0;
      end if;
      if v_school_budget is null then
        v_unknowns := v_unknowns || jsonb_build_array(format('周次 %s 尚未保存 Study 周预算，负荷可行性未验证。', v_w));
      end if;
      if v_w_after_unest > 0 then
        v_unknowns := v_unknowns || jsonb_build_array(format('周次 %s 存在 %s 项未填估时的待执行任务，负荷可行性未验证。', v_w, v_w_after_unest));
      end if;
    end if;

    v_c_loads := '[]'::jsonb;
    for v_c in
      select distinct cid from (
        select unnest(v_courses) as cid
        union
        select val->>'courseId' from jsonb_each(v_initial_tasks) t(k, val)
          where val->>'week' = v_w and val->>'disposition' = 'active' and not (val->>'done')::boolean
        union
        select val->>'courseId' from jsonb_each(v_tasks) t(k, val)
          where val->>'week' = v_w and val->>'disposition' = 'active' and not (val->>'done')::boolean
      ) cs order by cid
    loop
      select coalesce(sum((val->>'estimateMinutes')::numeric::int) filter (where val ? 'estimateMinutes'), 0)::int,
        count(*) filter (where not (val ? 'estimateMinutes'))::int,
        count(*)::int
      into v_c_before_est, v_c_before_unest, v_c_before_cnt
      from jsonb_each(v_initial_tasks) t(k, val)
      where val->>'week' = v_w and val->>'courseId' = v_c
        and val->>'disposition' = 'active' and not (val->>'done')::boolean;

      select coalesce(sum((val->>'estimateMinutes')::numeric::int) filter (where val ? 'estimateMinutes'), 0)::int,
        count(*) filter (where not (val ? 'estimateMinutes'))::int,
        count(*)::int,
        coalesce(jsonb_agg(val->>'id' order by (val->>'position')::bigint, val->>'id'), '[]'::jsonb)
      into v_c_after_est, v_c_after_unest, v_c_after_cnt, v_c_after_ids
      from jsonb_each(v_tasks) t(k, val)
      where val->>'week' = v_w and val->>'courseId' = v_c
        and val->>'disposition' = 'active' and not (val->>'done')::boolean;

      v_c_weight := case when v_targets ? v_c then (v_targets->>v_c)::double precision else null end;
      v_c_budget := case when v_school_budget is not null and v_c_weight is not null
        then floor(v_c_weight * v_school_budget + 0.5)::int else null end;

      if p_recorded_school is not null then
        v_c_rec := coalesce((p_recorded_school->v_w->>v_c)::int,0);
      else
        select coalesce(sum((s.payload->>'minutes')::int), 0)::int into v_c_rec
        from public.desk_entities s
        where s.user_id = p_uid and s.kind = 'sessions' and not s.deleted
          and s.payload->>'subjectId' = v_c
          and (s.payload->>'day')::date >= v_w::date
          and (s.payload->>'day')::date < (v_w::date + 7)
          and (s.payload->>'day')::date <= v_clock_day;
      end if;
      v_c_rem := case when v_c_budget is null then null else greatest(0, v_c_budget - v_c_rec) end;
      v_c_reasons := '[]'::jsonb;
      if v_w::date < p_classify_week then
        v_c_status := 'historical';
        v_c_excess := null;
      else
        if v_school_budget is null then v_c_reasons := v_c_reasons || '["noSavedPlan"]'::jsonb;
        elsif v_c_weight is null then v_c_reasons := v_c_reasons || '["noCourseAllocation"]'::jsonb; end if;
        if v_c_after_unest > 0 then v_c_reasons := v_c_reasons || '["missingEstimate"]'::jsonb; end if;
        if jsonb_array_length(v_c_reasons) > 0 then
          v_c_status := 'unverified';
          v_c_excess := null;
        elsif v_c_after_est > v_c_rem then
          v_c_status := 'over_budget';
          v_c_excess := v_c_after_est - v_c_rem;
          if v_c = any(v_courses) then
            v_risks := v_risks || jsonb_build_array(format(
              '周次 %s 课程 %s 预计负荷超出学科剩余分配 %s 分钟。', v_w, v_c, v_c_excess));
          end if;
        else
          v_c_status := 'within_budget';
          v_c_excess := 0;
        end if;
      end if;

      v_c_loads := v_c_loads || jsonb_build_array(jsonb_build_object(
        'week', v_w,
        'courseId', v_c,
        'before', jsonb_build_object('estimatedMinutes', v_c_before_est, 'unestimatedCount', v_c_before_unest, 'taskCount', v_c_before_cnt),
        'after', jsonb_build_object('estimatedMinutes', v_c_after_est, 'unestimatedCount', v_c_after_unest, 'taskCount', v_c_after_cnt),
        'targetWeight', v_c_weight,
        'courseBudget', v_c_budget,
        'recordedMinutes', v_c_rec,
        'courseRemaining', v_c_rem,
        'status', v_c_status,
        'excessMinutes', v_c_excess,
        'tradeoffTaskIds', case when v_c_status = 'over_budget' then v_c_after_ids else '[]'::jsonb end,
        'reasons', v_c_reasons
      ));
    end loop;

    v_load := v_load || jsonb_build_array(jsonb_build_object(
      'week', v_w,
      'before', jsonb_build_object('estimatedMinutes', v_w_before_est, 'unestimatedCount', v_w_before_unest, 'taskCount', v_w_before_cnt),
      'after', jsonb_build_object('estimatedMinutes', v_w_after_est, 'unestimatedCount', v_w_after_unest, 'taskCount', v_w_after_cnt),
      'schoolBudget', v_school_budget,
      'recordedSchoolMinutes', v_rec_school,
      'schoolRemaining', v_school_rem,
      'status', v_w_status,
      'excessMinutes', v_w_excess,
      'reasons', v_w_reasons,
      'courses', v_c_loads
    ));
  end loop;

  return jsonb_build_object(
    'effects', jsonb_build_object('tasks', v_effects_list),
    'changes', v_changes,
    'preview', jsonb_build_object(
      'proposalId', p_request->>'proposalId',
      'snapshotId', p_snapshot_id::text,
      'termId', v_term_id,
      'currentWeek', to_char(p_classify_week, 'YYYY-MM-DD'),
      'targetWeek', p_request->>'targetWeek',
      'summary', p_request->>'summary',
      'unchangedTaskCount', v_unchanged_count,
      'affectedTaskCount', jsonb_array_length(v_effects_list),
      'affectedCourseIds', coalesce((select jsonb_agg(c order by c) from unnest(v_courses) c), '[]'::jsonb),
      'affectedWeeks', coalesce((select jsonb_agg(w order by w) from unnest(v_weeks) w), '[]'::jsonb),
      'items', v_items,
      'groupOrders', v_group_orders,
      'load', v_load,
      'risks', v_risks,
      'unknowns', v_unknowns
    )
  );
end;
$$;
revoke all on function desk_private.dot_simulate_proposal(uuid, jsonb, uuid, date, date, timestamptz, text, jsonb)
  from public, anon, authenticated;

-- Evaluate reverse-order safe compensation undo for an applied proposal.
create function desk_private.dot_undo_plan(
  p_uid uuid,
  p_prop desk_private.prep_proposals,
  p_reason text
) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_conflicts jsonb := '[]'::jsonb;
  v_latest uuid;
  v_post_versions jsonb := coalesce(p_prop.applied_result->'postVersions', '{}'::jsonb);
  v_post_groups jsonb := coalesce(p_prop.applied_result->'postGroups', '[]'::jsonb);
  v_kv record;
  v_row public.desk_entities%rowtype;
  v_grp jsonb;
  v_live_members jsonb;
  v_diff_id text;
  v_ef jsonb;
  v_ref_id text;
  v_sim_tasks jsonb;
  v_before jsonb;
  v_restored jsonb;
  v_fields jsonb;
  v_items jsonb := '[]'::jsonb;
  v_changes jsonb := '[]'::jsonb;
  v_events jsonb := '[]'::jsonb;
  v_order_rec jsonb;
  v_restored_ids jsonb;
  v_colliding text[];
  v_undo_reason text := coalesce(nullif(btrim(p_reason), ''), '撤销最近一次已应用提案');
  v_uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
begin
  if p_prop.status <> 'applied' then
    return jsonb_build_object(
      'canUndo', false,
      'conflicts', jsonb_build_array(jsonb_build_object(
        'taskId', null, 'path', 'proposal.status',
        'reason', case when p_prop.status = 'undone' then '该提案已撤销，不能重复撤销。'
          else '仅已批准执行的提案可执行安全撤销。' end)),
      'items', '[]'::jsonb, 'changes', '[]'::jsonb, 'events', '[]'::jsonb
    );
  end if;

  select p.proposal_id into v_latest
  from desk_private.prep_proposals p
  where p.user_id = p_uid and p.status = 'applied'
  order by p.apply_event_seq desc limit 1;

  if v_latest is distinct from p_prop.proposal_id then
    v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
      'taskId', null, 'path', 'proposal.order',
      'reason', '仅允许撤销最近一次实际应用且尚未撤销的提案批次。'));
  end if;

  for v_kv in select key, (value#>>'{}')::bigint as ver from jsonb_each(v_post_versions) order by key loop
    select * into v_row from public.desk_entities e
      where e.user_id = p_uid and e.kind = 'prepTasks' and e.id = v_kv.key;
    if not found or v_row.deleted then
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
        'taskId', v_kv.key, 'path', 'prep.tasks.' || v_kv.key,
        'reason', format('任务 "%s" 已不存在或已删除。', v_kv.key)));
    elsif v_row.version <> v_kv.ver then
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
        'taskId', v_kv.key, 'path', 'prep.tasks.' || v_kv.key,
        'reason', case when (v_row.payload->>'done')::boolean
          then format('任务 "%s" 在提案执行后已完成，禁止覆盖完成记录。', v_kv.key)
          else format('任务 "%s" 在提案执行后已被再次修改或重排（版本 %s -> %s）。', v_kv.key, v_kv.ver, v_row.version)
        end));
    elsif (v_row.payload->>'done')::boolean and exists (
      select 1 from jsonb_array_elements(p_prop.effects->'tasks') ef where ef->>'id' = v_kv.key
    ) then
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
        'taskId', v_kv.key, 'path', 'prep.tasks.' || v_kv.key,
        'reason', format('已完成任务 "%s" 受保护，不能撤销。', v_kv.key)));
    end if;
  end loop;

  for v_grp in select value from jsonb_array_elements(v_post_groups) loop
    select coalesce(jsonb_object_agg(e.id, e.version), '{}'::jsonb)
    into v_live_members
    from public.desk_entities e
    where e.user_id = p_uid and e.kind = 'prepTasks' and not e.deleted
      and e.payload->>'termId' = p_prop.term_id
      and e.payload->>'courseId' = v_grp->>'courseId'
      and e.payload->>'week' = v_grp->>'week'
      and coalesce(e.payload->>'disposition', 'active') = 'active';

    if v_live_members is distinct from (v_grp->'members') then
      for v_diff_id in
        select distinct k from (
          select jsonb_object_keys(v_live_members) as k
          union
          select jsonb_object_keys(coalesce(v_grp->'members', '{}'::jsonb)) as k
        ) keys
        where (v_live_members->k) is distinct from (v_grp->'members'->k)
        order by k
      loop
        if not exists (
          select 1 from jsonb_array_elements(v_conflicts) c where c->>'taskId' = v_diff_id
        ) then
          v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
            'taskId', v_diff_id,
            'path', format('prep.groups.%s.%s', v_grp->>'courseId', v_grp->>'week'),
            'reason', format('同组（%s · %s）任务 "%s" 在提案执行后发生新增或变更。', v_grp->>'courseId', v_grp->>'week', v_diff_id)));
        end if;
      end loop;
    end if;
  end loop;

  v_live_members := desk_private.dot_merge_sources(p_uid,v_post_versions);
  for v_ref_id in select k from jsonb_object_keys(v_live_members || (p_prop.applied_result->'mergeSources')) k
    where v_live_members->k is distinct from p_prop.applied_result->'mergeSources'->k loop
    v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
      'taskId',v_ref_id,'path','prep.tasks.' || v_ref_id,'reason','执行后任务合并关系已改变。'));
  end loop;

  if jsonb_array_length(v_conflicts) > 0 then
    return jsonb_build_object(
      'canUndo', false, 'conflicts', v_conflicts,
      'items', '[]'::jsonb, 'changes', '[]'::jsonb, 'events', '[]'::jsonb
    );
  end if;

  select coalesce(jsonb_object_agg(e.id, desk_private.dot_canonical_task(e.payload)), '{}'::jsonb)
  into v_sim_tasks
  from public.desk_entities e
  where e.user_id = p_uid and e.kind = 'prepTasks' and not e.deleted and e.payload->>'termId' = p_prop.term_id;

  -- Replay task effects in strict reverse operation order to restore exact pre-batch fields or void batch-created tasks.
  for v_ef in
    select ef.value
    from jsonb_array_elements(p_prop.effects->'tasks') with ordinality ef(value, ord)
    order by (
      select coalesce(max(op_ord), 0)
      from jsonb_array_elements(p_prop.request->'operations') with ordinality op(val, op_ord)
      where op.val->>'taskId' = ef.value->>'id'
        or ((ef.value->>'id') ~* v_uuid_re and lower(op.val->>'taskId') = lower(ef.value->>'id'))
        or (op.val->>'action' = 'reorder' and (
          (op.val->'taskIds') @> jsonb_build_array(ef.value->>'id')
          or ((ef.value->>'id') ~* v_uuid_re and (op.val->'taskIds') @> jsonb_build_array(lower(ef.value->>'id')))
        ))
    ) desc, ef.ord desc
  loop
    select * into v_row from public.desk_entities e
      where e.user_id = p_uid and e.kind = 'prepTasks' and e.id = v_ef->>'id' and not e.deleted;
    v_before := desk_private.dot_canonical_task(v_row.payload);

    if v_ef->'before' = 'null'::jsonb then
      v_restored := (v_before - 'mergedInto') || jsonb_build_object(
        'done', false,
        'disposition', 'voided',
        'reason', v_undo_reason
      );
    else
      v_restored := desk_private.dot_canonical_task(v_ef->'before');
    end if;

    if not desk_private.valid_prep_payload('prepTasks', v_row.id, v_restored) then
      raise exception 'Invalid undo task payload: %', v_row.id using errcode = '22023';
    end if;

    select coalesce(jsonb_agg(k order by k), '[]'::jsonb) into v_fields
    from jsonb_object_keys(v_restored || v_before) k
    where (v_restored->k) is distinct from (v_before->k);

    v_sim_tasks := jsonb_set(v_sim_tasks, array[v_row.id], v_restored, true);
    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'taskId', v_row.id,
      'title', v_restored->>'title',
      'originalAction', v_ef->>'action',
      'before', v_before,
      'after', v_restored,
      'restoredFields', v_fields
    ));
    v_changes := v_changes || jsonb_build_array(jsonb_build_object(
      'kind', 'prepTasks',
      'id', v_row.id,
      'expected', v_row.version,
      'ordinal', v_row.ordinal,
      'deleted', false,
      'payload', v_restored
    ));
    v_events := v_events || jsonb_build_array(jsonb_build_object(
      'id', v_row.id,
      'version', v_row.version,
      'before', desk_private.prep_state(v_before),
      'after', desk_private.prep_state(v_restored),
      'fields', v_fields
    ));
  end loop;

  -- Verify lossless restoration of all touched group orders and absence of position collisions in reordered groups.
  for v_order_rec in select value from jsonb_array_elements(coalesce(p_prop.preview->'groupOrders', '[]'::jsonb)) loop
    select coalesce(jsonb_agg(val->>'id' order by (val->>'position')::bigint, val->>'id'), '[]'::jsonb)
    into v_restored_ids
    from jsonb_each(v_sim_tasks) t(k, val)
    where val->>'courseId' = v_order_rec->>'courseId'
      and val->>'week' = v_order_rec->>'week'
      and val->>'disposition' = 'active';

    v_colliding := '{}';
    if exists (
      select 1 from jsonb_array_elements(p_prop.request->'operations') op
      where op->>'action' = 'reorder'
        and op->>'courseId' = v_order_rec->>'courseId'
        and op->>'week' = v_order_rec->>'week'
    ) then
      select coalesce(array_agg(distinct a.val->>'id' order by a.val->>'id'), '{}')
      into v_colliding
      from jsonb_each(v_sim_tasks) a(k, val)
      where a.val->>'courseId' = v_order_rec->>'courseId'
        and a.val->>'week' = v_order_rec->>'week'
        and a.val->>'disposition' = 'active'
        and exists (
          select 1 from jsonb_each(v_sim_tasks) b(k2, val2)
          where b.val2->>'courseId' = v_order_rec->>'courseId'
            and b.val2->>'week' = v_order_rec->>'week'
            and b.val2->>'disposition' = 'active'
            and b.val2->>'id' <> a.val->>'id'
            and (b.val2->>'position')::bigint = (a.val->>'position')::bigint
            and (not (a.val->>'done')::boolean or not (b.val2->>'done')::boolean)
        );
    end if;

    if v_restored_ids is distinct from (v_order_rec->'beforeIds') or cardinality(v_colliding) > 0 then
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
        'taskId', coalesce(v_colliding[1], null),
        'path', format('prep.groups.%s.%s', v_order_rec->>'courseId', v_order_rec->>'week'),
        'reason', format('无法无损恢复组（%s · %s）的原任务顺序。', v_order_rec->>'courseId', v_order_rec->>'week')));
    end if;
  end loop;

  if jsonb_array_length(v_conflicts) > 0 then
    return jsonb_build_object(
      'canUndo', false, 'conflicts', v_conflicts,
      'items', '[]'::jsonb, 'changes', '[]'::jsonb, 'events', '[]'::jsonb
    );
  end if;

  return jsonb_build_object(
    'canUndo', true,
    'conflicts', '[]'::jsonb,
    'items', v_items,
    'changes', v_changes,
    'events', v_events
  );
end;
$$;
revoke all on function desk_private.dot_undo_plan(uuid, desk_private.prep_proposals, text)
  from public, anon, authenticated;

-- Review and approval must evaluate the same week and course conclusions.
create function desk_private.dot_load_conflicts(saved jsonb, live jsonb, current_week date)
returns jsonb language sql immutable set search_path = '' as $$
  with weeks as (
    select w, (select x from jsonb_array_elements(saved->'load') x where x->>'week'=w->>'week') as prior
    from jsonb_array_elements(live->'load') w where (w->>'week')::date >= current_week
  ), metrics as (
    select 'study.weeks.' || (w->>'week') || '.budget' as path, w as metric, prior from weeks
    union all
    select 'study.weeks.' || (w->>'week') || '.' || (c->>'courseId'), c,
      (select x from jsonb_array_elements(prior->'courses') x where x->>'courseId'=c->>'courseId')
    from weeks cross join lateral jsonb_array_elements(w->'courses') c
    where saved->'affectedCourseIds' ? (c->>'courseId')
  )
  select coalesce(jsonb_agg(jsonb_build_object('path',path,'reason','负荷结论已改变，请重新预览。') order by path),'[]'::jsonb)
  from metrics where prior is null or metric->>'status' is distinct from prior->>'status'
    or (metric->>'status'='over_budget' and metric->'excessMinutes' is distinct from prior->'excessMinutes')
$$;
revoke all on function desk_private.dot_load_conflicts(jsonb,jsonb,date) from public, anon, authenticated;

create function desk_private.dot_bound_simulation(p_uid uuid, request jsonb, snap desk_private.dot_snapshots,
  current_week date, as_of timestamptz, zone text) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  observed_week date := (snap.manifest->>'currentWeek')::date;
  original jsonb;
  live jsonb;
  conflicts jsonb;
begin
  original := desk_private.dot_simulate_proposal(p_uid,request,snap.id,observed_week,observed_week,
    snap.observed_at,snap.manifest->>'timezone',snap.manifest->'recordedSchool');
  live := desk_private.dot_simulate_proposal(p_uid,request,snap.id,current_week,current_week,as_of,zone);
  conflicts := desk_private.dot_load_conflicts(original->'preview',live->'preview',current_week);
  if original->'effects' is distinct from live->'effects' or jsonb_array_length(conflicts)>0 then
    raise exception '规划基线后的负荷或任务差异已改变，请重新规划。' using errcode='40001', detail=conflicts::text;
  end if;
  return original;
end;
$$;
revoke all on function desk_private.dot_bound_simulation(uuid,jsonb,desk_private.dot_snapshots,date,timestamptz,text)
  from public, anon, authenticated;

-- Read-only server verification & preview RPC.
create function desk_private.desk_dot_preview(proposal_json text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_covered desk_private.prep_coverage%rowtype;
  v_now timestamptz;
  v_wk record;
  v_request jsonb;
  v_snap desk_private.dot_snapshots%rowtype;
  v_snap_week date;
  v_read_set jsonb;
  v_conflicts jsonb;
  v_sim jsonb;
begin
  if v_uid is null then raise exception 'Authentication required' using errcode = '42501'; end if;
  perform set_config('response.headers', '[{"Cache-Control":"no-store"}]', true);
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 0));

  select * into v_covered from desk_private.prep_coverage c where c.user_id = v_uid;
  if not found then return '{"protocol":1}'::jsonb; end if;

  v_now := greatest(clock_timestamp(), v_covered.last_accepted_at);
  select * into v_wk from desk_private.prep_week(v_uid, v_now);

  v_request := desk_private.dot_parse_proposal(proposal_json);
  delete from desk_private.dot_snapshots d where d.user_id = v_uid and d.expires_at <= v_now;

  select * into v_snap from desk_private.dot_snapshots d
    where d.user_id = v_uid and d.id = (v_request->>'snapshotId')::uuid;
  if not found then
    raise exception '原始规划基线不存在、不属于当前账户或已超过 7 天有效期，请重新读取快照并开始新规划。'
      using errcode = '22023', detail = 'DOT_SNAPSHOT_INVALID';
  end if;

  v_read_set := desk_private.dot_crop_read_set(v_snap.manifest, v_request);
  v_snap_week := (v_snap.manifest->>'currentWeek')::date;
  v_conflicts := desk_private.dot_check_read_set(v_uid, v_request->>'termId', v_read_set);

  if jsonb_array_length(v_conflicts) > 0 then
    return jsonb_build_object(
      'protocol', 2,
      'ok', false,
      'dotWritesEnabled', v_covered.writes_enabled and v_covered.dot_writes_enabled,
      'conflicts', v_conflicts,
      'snapshot', jsonb_build_object(
        'snapshotId', v_snap.id,
        'observedAt', v_snap.observed_at,
        'expiresAt', v_snap.expires_at,
        'snapshotWeek', v_snap_week,
        'serverWeek', v_wk.week,
        'crossWeek', v_wk.week > v_snap_week
      )
    );
  end if;

  v_sim := desk_private.dot_bound_simulation(v_uid,v_request,v_snap,v_wk.week,v_now,v_wk.timezone);

  return jsonb_build_object(
    'protocol', 2,
    'ok', true,
    'dotWritesEnabled', v_covered.writes_enabled and v_covered.dot_writes_enabled,
    'conflicts', '[]'::jsonb,
    'snapshot', jsonb_build_object(
      'snapshotId', v_snap.id,
      'observedAt', v_snap.observed_at,
      'expiresAt', v_snap.expires_at,
      'snapshotWeek', v_snap_week,
      'serverWeek', v_wk.week,
      'crossWeek', v_wk.week > v_snap_week
    ),
    'request', desk_private.dot_redact(v_request),
    'preview', desk_private.dot_redact(v_sim->'preview'),
    'effects', desk_private.dot_redact(v_sim->'effects')
  );
end;
$$;
revoke all on function desk_private.desk_dot_preview(text) from public, anon;
grant execute on function desk_private.desk_dot_preview(text) to authenticated;

-- Dedicated closed-union Dot command entrypoint (save / reject / apply / undo).
-- Never accepts raw entity changes.
create function desk_private.desk_dot_command(operation_id uuid, command jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_covered desk_private.prep_coverage%rowtype;
  v_receipt desk_private.prep_receipts%rowtype;
  v_accepted timestamptz;
  v_wk record;
  v_cmd_type text;
  v_receipt_cmd jsonb;
  v_request jsonb;
  v_snap desk_private.dot_snapshots%rowtype;
  v_snap_week date;
  v_read_set jsonb;
  v_conflicts jsonb;
  v_sim jsonb;
  v_prop desk_private.prep_proposals%rowtype;
  v_next_pseq bigint;
  v_reason text;
  v_batch_seq bigint;
  v_idx integer := 0;
  v_ef jsonb;
  v_old_state jsonb;
  v_new_state jsonb;
  v_post_versions jsonb := '{}'::jsonb;
  v_post_groups jsonb := '[]'::jsonb;
  v_grp jsonb;
  v_members jsonb;
  v_tid text;
  v_ver bigint;
  v_undo jsonb;
  v_voided_ids jsonb := '[]'::jsonb;
  v_result jsonb;
begin
  if v_uid is null then raise exception 'Authentication required' using errcode = '42501'; end if;
  perform set_config('response.headers', '[{"Cache-Control":"no-store"}]', true);
  if operation_id is null or jsonb_typeof(command) <> 'object' or command ? 'changes' then
    raise exception 'Invalid Dot command envelope' using errcode = '22023';
  end if;
  v_cmd_type := command->>'type';
  if v_cmd_type is null or v_cmd_type not in ('save','reject','apply','undo') then
    raise exception 'Unknown Dot command type' using errcode = '22023';
  end if;

  case v_cmd_type
    when 'save' then
      if command - array['type','proposalJson','expectedEffects'] <> '{}'::jsonb
        or jsonb_typeof(command->'proposalJson') <> 'string' then
        raise exception 'Invalid Dot save command fields' using errcode = '22023';
      end if;
      v_request := desk_private.dot_parse_proposal(command->>'proposalJson');
      v_receipt_cmd := jsonb_build_object('protocol', 'dot_v1', 'type', 'save', 'request', v_request)
        || (command - array['type','proposalJson']);

    when 'reject' then
      if command - array['type','proposalId','expectedVersion','reason'] <> '{}'::jsonb
        or not (command ?& array['type','proposalId','expectedVersion','reason'])
        or jsonb_typeof(command->'proposalId') <> 'string'
        or (command->>'proposalId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        or not desk_private.dot_valid_int(command->'expectedVersion', 1, 9007199254740991)
        or jsonb_typeof(command->'reason') <> 'string'
        or desk_private.dot_text_length(command->>'reason') > 500
        or (command->>'reason') !~ '[^[:space:]]' then
        raise exception 'Invalid Dot reject command fields' using errcode = '22023';
      end if;
      v_reason := command->>'reason';
      v_receipt_cmd := jsonb_build_object(
        'protocol', 'dot_v1', 'type', 'reject',
        'proposalId', lower(command->>'proposalId'),
        'expectedVersion', (command->>'expectedVersion')::numeric::bigint,
        'reason', v_reason
      );

    when 'apply' then
      if command - array['type','proposalId','expectedVersion'] <> '{}'::jsonb
        or not (command ?& array['type','proposalId','expectedVersion'])
        or jsonb_typeof(command->'proposalId') <> 'string'
        or (command->>'proposalId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        or not desk_private.dot_valid_int(command->'expectedVersion', 1, 9007199254740991) then
        raise exception 'Invalid Dot apply command fields' using errcode = '22023';
      end if;
      v_receipt_cmd := jsonb_build_object(
        'protocol', 'dot_v1', 'type', 'apply',
        'proposalId', lower(command->>'proposalId'),
        'expectedVersion', (command->>'expectedVersion')::numeric::bigint
      );

    when 'undo' then
      if command - array['type','proposalId','expectedVersion','reason'] <> '{}'::jsonb
        or not (command ?& array['type','proposalId','expectedVersion','reason'])
        or jsonb_typeof(command->'proposalId') <> 'string'
        or (command->>'proposalId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        or not desk_private.dot_valid_int(command->'expectedVersion', 1, 9007199254740991)
        or jsonb_typeof(command->'reason') <> 'string'
        or desk_private.dot_text_length(command->>'reason') > 500
        or (command->>'reason') !~ '[^[:space:]]' then
        raise exception 'Invalid Dot undo command fields' using errcode = '22023';
      end if;
      v_reason := command->>'reason';
      v_receipt_cmd := jsonb_build_object(
        'protocol', 'dot_v1', 'type', 'undo',
        'proposalId', lower(command->>'proposalId'),
        'expectedVersion', (command->>'expectedVersion')::numeric::bigint,
        'reason', v_reason
      );
  end case;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 0));

  select * into v_covered from desk_private.prep_coverage c where c.user_id = v_uid;
  if not found then
    raise exception 'Rolling Prep protocol is not enabled' using errcode = '22023';
  end if;

  select * into v_receipt from desk_private.prep_receipts r
    where r.user_id = v_uid and r.operation_id = desk_dot_command.operation_id;
  if found then
    if v_receipt.changes <> 'null'::jsonb or v_receipt.command is distinct from v_receipt_cmd then
      raise exception 'Operation ID reused with a different request' using errcode = '22023';
    end if;
    return v_receipt.result;
  end if;
  if exists (select 1 from public.desk_operations o where o.user_id = v_uid and o.id = operation_id) then
    raise exception 'Operation ID belongs to protocol v1' using errcode = '22023';
  end if;

  if not v_covered.writes_enabled or not v_covered.dot_writes_enabled then
    raise exception 'Dot 提案写入当前已暂停，既有快照、提案与历史仍可读取。'
      using errcode = '55000', detail = 'DOT_PROPOSALS_PAUSED';
  end if;

  v_accepted := greatest(clock_timestamp(), v_covered.last_accepted_at);
  select * into v_wk from desk_private.prep_week(v_uid, v_accepted);

  if v_cmd_type = 'save' then
    select * into v_prop from desk_private.prep_proposals p
      where p.user_id = v_uid and p.proposal_id = (v_request->>'proposalId')::uuid;
    if found then
      if v_prop.request is distinct from v_request then
        raise exception 'proposalId 已存在且请求内容不同，请生成新的 proposalId。'
          using errcode = '22023', detail = 'DOT_PROPOSAL_ID_CONFLICT';
      end if;
      v_result := jsonb_build_object(
        'operationId', operation_id,
        'type', 'save',
        'proposalId', v_prop.proposal_id,
        'status', v_prop.status,
        'version', v_prop.version,
        'acceptedAt', v_prop.created_at,
        'idempotentReplay', true
      );
      insert into desk_private.prep_receipts(user_id, operation_id, changes, command, result)
      values (v_uid, operation_id, 'null'::jsonb, v_receipt_cmd, v_result);
      return v_result;
    end if;

    delete from desk_private.dot_snapshots d where d.user_id = v_uid and d.expires_at <= v_accepted;
    select * into v_snap from desk_private.dot_snapshots d
      where d.user_id = v_uid and d.id = (v_request->>'snapshotId')::uuid;
    if not found then
      raise exception '原始规划基线不存在、不属于当前账户或已超过 7 天有效期，请重新读取快照并开始新规划。'
        using errcode = '22023', detail = 'DOT_SNAPSHOT_INVALID';
    end if;

    v_snap_week := (v_snap.manifest->>'currentWeek')::date;
    v_read_set := desk_private.dot_crop_read_set(v_snap.manifest, v_request);
    v_conflicts := desk_private.dot_check_read_set(v_uid, v_request->>'termId', v_read_set);
    if jsonb_array_length(v_conflicts) > 0 then
      raise exception '原始规划基线所观察的依赖已变化（%），请刷新并新建提案。', v_conflicts#>>'{0,path}'
        using errcode = '40001', detail = v_conflicts::text;
    end if;

    v_sim := desk_private.dot_bound_simulation(v_uid,v_request,v_snap,v_wk.week,v_accepted,v_wk.timezone);
    if command ? 'expectedEffects'
      and desk_private.dot_redact(v_sim->'effects') is distinct from desk_private.dot_redact(command->'expectedEffects') then
      raise exception '客户端预览结果与服务端规范化计算不一致，请重新生成预览。'
        using errcode = '22023', detail = 'DOT_PREVIEW_MISMATCH';
    end if;

    select coalesce(max(p.proposal_seq), 0) + 1 into v_next_pseq
      from desk_private.prep_proposals p where p.user_id = v_uid;

    insert into desk_private.prep_proposals (
      user_id, proposal_id, proposal_seq, status, version,
      snapshot_id, snapshot_observed_at, snapshot_week, term_id, target_week,
      summary, operation_count, channel, created_at, created_by, save_operation_id,
      request, read_set, preview, effects
    ) values (
      v_uid, (v_request->>'proposalId')::uuid, v_next_pseq, 'pending', 1,
      v_snap.id, v_snap.observed_at, v_snap_week, v_request->>'termId', (v_request->>'targetWeek')::date,
      v_request->>'summary', jsonb_array_length(v_request->'operations'), 'dot_workspace',
      v_accepted, v_uid, operation_id,
      v_request, v_read_set, v_sim->'preview', v_sim->'effects'
    );

    update desk_private.prep_coverage set last_accepted_at = v_accepted where user_id = v_uid;
    v_result := jsonb_build_object(
      'operationId', operation_id,
      'type', 'save',
      'proposalId', v_request->>'proposalId',
      'proposalSeq', v_next_pseq,
      'status', 'pending',
      'version', 1,
      'acceptedAt', v_accepted,
      'actorUid', v_uid
    );
    insert into desk_private.prep_receipts(user_id, operation_id, changes, command, result)
    values (v_uid, operation_id, 'null'::jsonb, v_receipt_cmd, v_result);
    return v_result;
  end if;

  select * into v_prop from desk_private.prep_proposals p
    where p.user_id = v_uid and p.proposal_id = (lower(command->>'proposalId'))::uuid;
  if not found then
    raise exception '提案不存在或不属于当前账户。' using errcode = '22023', detail = 'DOT_PROPOSAL_MISSING';
  end if;

  if v_cmd_type = 'reject' then
    if v_prop.status <> 'pending' or v_prop.version <> (command->>'expectedVersion')::numeric::bigint then
      raise exception '提案状态或版本已变化（当前状态：%），无法拒绝。', v_prop.status
        using errcode = '40001', detail = 'DOT_PROPOSAL_STATE';
    end if;
    update desk_private.prep_proposals
    set status = 'rejected',
        version = v_prop.version + 1,
        decision_at = v_accepted,
        decided_by = v_uid,
        decision_reason = v_reason,
        decision_operation_id = operation_id
    where user_id = v_uid and proposal_id = v_prop.proposal_id;

    update desk_private.prep_coverage set last_accepted_at = v_accepted where user_id = v_uid;
    v_result := jsonb_build_object(
      'operationId', operation_id,
      'type', 'reject',
      'proposalId', v_prop.proposal_id,
      'status', 'rejected',
      'version', v_prop.version + 1,
      'acceptedAt', v_accepted,
      'actorUid', v_uid,
      'reason', v_reason
    );
    insert into desk_private.prep_receipts(user_id, operation_id, changes, command, result)
    values (v_uid, operation_id, 'null'::jsonb, v_receipt_cmd, v_result);
    return v_result;
  end if;

  if v_cmd_type = 'apply' then
    if v_prop.status <> 'pending' or v_prop.version <> (command->>'expectedVersion')::numeric::bigint then
      raise exception '提案状态或版本已变化（当前状态：%），无法重复或过期批准。', v_prop.status
        using errcode = '40001', detail = 'DOT_PROPOSAL_STATE';
    end if;

    v_conflicts := desk_private.dot_check_read_set(v_uid, v_prop.term_id, v_prop.read_set);
    if jsonb_array_length(v_conflicts) > 0 then
      raise exception '规划依赖已变化（%），请刷新并新建提案。', v_conflicts#>>'{0,path}'
        using errcode = '40001', detail = v_conflicts::text;
    end if;

    v_sim := desk_private.dot_simulate_proposal(
      v_uid, v_prop.request, v_prop.snapshot_id, v_wk.week, v_wk.week, v_accepted, v_wk.timezone
    );
    if (v_sim->'effects') is distinct from v_prop.effects then
      raise exception '当前重算结果与已审核预览不一致，请刷新并新建提案。'
        using errcode = '40001', detail = 'DOT_EFFECT_DRIFT';
    end if;

    v_conflicts := desk_private.dot_load_conflicts(v_prop.preview, v_sim->'preview', v_wk.week);
    if jsonb_array_length(v_conflicts) > 0 then
      raise exception '规划负荷结论已改变（%），请刷新并新建提案。', v_conflicts#>>'{0,path}'
        using errcode = '40001', detail = v_conflicts::text;
    end if;

    perform desk_private.desk_commit_core(operation_id, v_sim->'changes');

    -- Post-commit relational & position invariants matching Phase 1 desk_commit_v2.
    if exists (
      select 1 from public.desk_entities e
      left join public.desk_entities t on t.user_id = e.user_id and t.kind = 'prepTasks' and t.id = e.payload->>'mergedInto'
      where e.user_id = v_uid and e.kind = 'prepTasks' and not e.deleted and e.payload->>'disposition' = 'merged'
        and (t.id is null or t.deleted or coalesce(t.payload->>'disposition','active') <> 'active'
          or t.payload->'termId' <> e.payload->'termId' or t.payload->'courseId' <> e.payload->'courseId'
          or ((t.payload->>'done')::boolean and exists (
            select 1 from jsonb_array_elements(v_prop.effects->'tasks') ef
            where ef->>'id' = e.id and ef->>'action' = 'merge'
          )))
    ) then
      raise exception 'Invalid merged target or incoming merge reference' using errcode = '22023';
    end if;

    if exists (
      select 1 from jsonb_array_elements(v_prop.effects->'tasks') ef
      join public.desk_entities e on e.user_id = v_uid and e.kind = 'prepTasks' and e.id = ef->>'id' and not e.deleted
      join public.desk_entities other on other.user_id = v_uid and other.kind = 'prepTasks' and other.id <> e.id
        and not other.deleted and coalesce(other.payload->>'disposition','active') = 'active'
        and other.payload->'termId' = e.payload->'termId'
        and other.payload->'courseId' = e.payload->'courseId'
        and other.payload->'week' = e.payload->'week'
        and other.payload->'position' = e.payload->'position'
      where coalesce(e.payload->>'disposition','active') = 'active'
        and (
          ef->'before' = 'null'::jsonb
          or (ef->'before'->'week') is distinct from (ef->'after'->'week')
          or (ef->'before'->'position') is distinct from (ef->'after'->'position')
        )
        and (not (e.payload->>'done')::boolean or not (other.payload->>'done')::boolean)
    ) or exists (
      select 1 from jsonb_array_elements(v_prop.request->'operations') op
      join public.desk_entities e on e.user_id = v_uid and e.kind = 'prepTasks' and not e.deleted
        and coalesce(e.payload->>'disposition','active') = 'active'
        and e.payload->>'termId' = v_prop.term_id
        and e.payload->>'courseId' = op->>'courseId'
        and e.payload->>'week' = op->>'week'
      join public.desk_entities other on other.user_id = v_uid and other.kind = 'prepTasks' and other.id <> e.id
        and not other.deleted and coalesce(other.payload->>'disposition','active') = 'active'
        and other.payload->'termId' = e.payload->'termId'
        and other.payload->'courseId' = e.payload->'courseId'
        and other.payload->'week' = e.payload->'week'
        and other.payload->'position' = e.payload->'position'
      where op->>'action' = 'reorder'
        and (not (e.payload->>'done')::boolean or not (other.payload->>'done')::boolean)
    ) then
      raise exception 'Prep sort positions collide' using errcode = '22023';
    end if;

    v_batch_seq := v_covered.last_seq + 1;
    v_idx := 0;
    for v_ef in select value from jsonb_array_elements(v_prop.effects->'tasks') loop
      v_old_state := case when v_ef->'before' = 'null'::jsonb then null else desk_private.prep_state(v_ef->'before') end;
      v_new_state := desk_private.prep_state(v_ef->'after');
      select e.version into v_ver from public.desk_entities e
        where e.user_id = v_uid and e.kind = 'prepTasks' and e.id = v_ef->>'id';
      v_post_versions := v_post_versions || jsonb_build_object(v_ef->>'id', v_ver);

      insert into desk_private.prep_events (
        user_id, seq, item_index, operation_id, task_id, term_id, course_id,
        action, reason, proposal_id, accepted_at, planning_timezone,
        before_version, after_version, before_state, after_state,
        changed_fields, rolled_out_from_week
      ) values (
        v_uid, v_batch_seq, v_idx, operation_id, v_ef->>'id', v_new_state->>'termId', v_new_state->>'courseId',
        v_ef->>'action', v_ef->>'reason', v_prop.proposal_id, v_accepted, v_wk.timezone,
        case when v_old_state is null then null else v_ver - 1 end, v_ver, v_old_state, v_new_state,
        array(
          select k from jsonb_object_keys(
            (v_ef->'after') || case when v_ef->'before' = 'null'::jsonb then '{}'::jsonb else v_ef->'before' end
          ) k
          where (v_ef->'after'->k) is distinct from (case when v_ef->'before' = 'null'::jsonb then '{}'::jsonb else v_ef->'before' end -> k)
          order by k
        ),
        case when v_old_state is not null
          and (v_old_state->>'week')::date = v_wk.week
          and v_old_state->'week' <> v_new_state->'week'
          then v_wk.week end
      );
      v_idx := v_idx + 1;
    end loop;

    -- Also track merge target versions in postVersions so undo verifies target was untouched.
    for v_tid in
      select distinct coalesce((
        select e.id from public.desk_entities e
        where e.user_id = v_uid and e.kind = 'prepTasks' and not e.deleted
          and (e.id = op->>'targetTaskId'
            or ((op->>'targetTaskId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
              and lower(e.id) = lower(op->>'targetTaskId')))
        order by (e.id = op->>'targetTaskId') desc, e.id limit 1
      ), op->>'targetTaskId')
      from jsonb_array_elements(v_prop.request->'operations') op
      where op->>'action' = 'merge'
    loop
      if not (v_post_versions ? v_tid) then
        select e.version into v_ver from public.desk_entities e
          where e.user_id = v_uid and e.kind = 'prepTasks' and e.id = v_tid and not e.deleted;
        v_post_versions := v_post_versions || jsonb_build_object(v_tid, v_ver);
      end if;
    end loop;

    for v_grp in select value from jsonb_array_elements(coalesce(v_prop.read_set->'groups', '[]'::jsonb)) loop
      select coalesce(jsonb_object_agg(e.id, e.version), '{}'::jsonb)
      into v_members
      from public.desk_entities e
      where e.user_id = v_uid and e.kind = 'prepTasks' and not e.deleted
        and e.payload->>'termId' = v_prop.term_id
        and e.payload->>'courseId' = v_grp->>'courseId'
        and e.payload->>'week' = v_grp->>'week'
        and coalesce(e.payload->>'disposition', 'active') = 'active';
      v_post_groups := v_post_groups || jsonb_build_array(jsonb_build_object(
        'courseId', v_grp->>'courseId',
        'week', v_grp->>'week',
        'members', v_members
      ));
    end loop;

    update desk_private.prep_coverage
    set last_seq = v_batch_seq, last_accepted_at = v_accepted
    where user_id = v_uid;

    v_result := jsonb_build_object(
      'operationId', operation_id,
      'type', 'apply',
      'proposalId', v_prop.proposal_id,
      'status', 'applied',
      'version', v_prop.version + 1,
      'acceptedAt', v_accepted,
      'actorUid', v_uid,
      'eventSeq', v_batch_seq,
      'executedWeek', v_wk.week,
      'crossWeek', v_wk.week > v_prop.snapshot_week,
      'postVersions', v_post_versions
    );

    update desk_private.prep_proposals
    set status = 'applied',
        version = v_prop.version + 1,
        decision_at = v_accepted,
        decided_by = v_uid,
        decision_operation_id = operation_id,
        executed_at = v_accepted,
        apply_event_seq = v_batch_seq,
        applied_result = jsonb_build_object(
          'operationId', operation_id,
          'eventSeq', v_batch_seq,
          'executedWeek', v_wk.week,
          'crossWeek', v_wk.week > v_prop.snapshot_week,
          'postVersions', v_post_versions,
          'mergeSources', desk_private.dot_merge_sources(v_uid,v_post_versions),
          'postGroups', v_post_groups
        )
    where user_id = v_uid and proposal_id = v_prop.proposal_id;

    insert into desk_private.prep_receipts(user_id, operation_id, changes, command, result)
    values (v_uid, operation_id, 'null'::jsonb, v_receipt_cmd, v_result);
    return v_result;
  end if;

  -- v_cmd_type = 'undo'
  if v_prop.status <> 'applied' or v_prop.version <> (command->>'expectedVersion')::numeric::bigint then
    raise exception '提案状态或版本已变化（当前状态：%），无法撤销。', v_prop.status
      using errcode = '40001', detail = 'DOT_PROPOSAL_STATE';
  end if;

  v_undo := desk_private.dot_undo_plan(v_uid, v_prop, v_reason);
  if not (v_undo->>'canUndo')::boolean then
    raise exception '无法安全撤销该提案（%：%）。',
      coalesce(v_undo#>>'{conflicts,0,taskId}', v_undo#>>'{conflicts,0,path}', '冲突'),
      coalesce(v_undo#>>'{conflicts,0,reason}', '后续数据已变化')
      using errcode = '40001', detail = (v_undo->'conflicts')::text;
  end if;

  perform desk_private.desk_commit_core(operation_id, v_undo->'changes');

  if exists (
    select 1 from public.desk_entities e
    left join public.desk_entities t on t.user_id = e.user_id and t.kind = 'prepTasks' and t.id = e.payload->>'mergedInto'
    where e.user_id = v_uid and e.kind = 'prepTasks' and not e.deleted and e.payload->>'disposition' = 'merged'
      and (t.id is null or t.deleted or coalesce(t.payload->>'disposition','active') <> 'active'
        or t.payload->'termId' <> e.payload->'termId' or t.payload->'courseId' <> e.payload->'courseId')
  ) then
    raise exception 'Undo violated incoming merge target invariant' using errcode = '22023';
  end if;

  v_batch_seq := v_covered.last_seq + 1;
  v_idx := 0;
  v_post_versions := '{}'::jsonb;
  for v_ef in select value from jsonb_array_elements(v_undo->'events') loop
    v_old_state := v_ef->'before';
    v_new_state := v_ef->'after';
    select e.version into v_ver from public.desk_entities e
      where e.user_id = v_uid and e.kind = 'prepTasks' and e.id = v_ef->>'id';
    v_post_versions := v_post_versions || jsonb_build_object(v_ef->>'id', v_ver);
    if v_new_state->>'disposition' = 'voided' then
      v_voided_ids := v_voided_ids || jsonb_build_array(v_ef->>'id');
    end if;

    insert into desk_private.prep_events (
      user_id, seq, item_index, operation_id, task_id, term_id, course_id,
      action, reason, proposal_id, accepted_at, planning_timezone,
      before_version, after_version, before_state, after_state,
      changed_fields, rolled_out_from_week
    ) values (
      v_uid, v_batch_seq, v_idx, operation_id, v_ef->>'id', v_new_state->>'termId', v_new_state->>'courseId',
      'undo', v_reason, v_prop.proposal_id, v_accepted, v_wk.timezone,
      (v_ef->>'version')::bigint, v_ver, v_old_state, v_new_state,
      array(select jsonb_array_elements_text(v_ef->'fields')),
      case when (v_old_state->>'week')::date = v_wk.week
        and v_old_state->>'disposition' = 'active'
        and v_new_state->>'disposition' = 'active'
        and v_old_state->'week' <> v_new_state->'week'
        then v_wk.week end
    );
    v_idx := v_idx + 1;
  end loop;

  update desk_private.prep_coverage
  set last_seq = v_batch_seq, last_accepted_at = v_accepted
  where user_id = v_uid;

  v_result := jsonb_build_object(
    'operationId', operation_id,
    'type', 'undo',
    'proposalId', v_prop.proposal_id,
    'status', 'undone',
    'version', v_prop.version + 1,
    'acceptedAt', v_accepted,
    'actorUid', v_uid,
    'eventSeq', v_batch_seq,
    'postVersions', v_post_versions,
    'voidedTaskIds', v_voided_ids
  );

  update desk_private.prep_proposals
  set status = 'undone',
      version = v_prop.version + 1,
      undone_at = v_accepted,
      undone_by = v_uid,
      undo_reason = v_reason,
      undo_operation_id = operation_id,
      undo_event_seq = v_batch_seq,
      undone_result = jsonb_build_object(
        'operationId', operation_id,
        'eventSeq', v_batch_seq,
        'postVersions', v_post_versions,
        'voidedTaskIds', v_voided_ids
      )
  where user_id = v_uid and proposal_id = v_prop.proposal_id;

  insert into desk_private.prep_receipts(user_id, operation_id, changes, command, result)
  values (v_uid, operation_id, 'null'::jsonb, v_receipt_cmd, v_result);
  return v_result;
end;
$$;
revoke all on function desk_private.desk_dot_command(uuid, jsonb) from public, anon;
grant execute on function desk_private.desk_dot_command(uuid, jsonb) to authenticated;

-- Paginated lightweight proposal list (excludes diff blobs so 200+ proposals paginate cleanly).
create function desk_private.desk_dot_proposals(before_seq bigint, page_size integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_covered desk_private.prep_coverage%rowtype;
  v_limit integer := coalesce(page_size, 20);
  v_latest_applied uuid;
  v_result jsonb;
begin
  if v_uid is null then raise exception 'Authentication required' using errcode = '42501'; end if;
  perform set_config('response.headers', '[{"Cache-Control":"no-store"}]', true);
  if v_limit not between 1 and 50 or (before_seq is not null and before_seq < 1) then
    raise exception 'Invalid Dot proposal pagination parameters' using errcode = '22023';
  end if;

  select * into v_covered from desk_private.prep_coverage c where c.user_id = v_uid;
  if not found then return '{"protocol":1}'::jsonb; end if;

  select p.proposal_id into v_latest_applied
  from desk_private.prep_proposals p
  where p.user_id = v_uid and p.status = 'applied'
  order by p.apply_event_seq desc limit 1;

  with candidates as (
    select p.*
    from desk_private.prep_proposals p
    where p.user_id = v_uid and (before_seq is null or p.proposal_seq < before_seq)
    order by p.proposal_seq desc
    limit v_limit + 1
  ), numbered as (
    select *, row_number() over (order by proposal_seq desc) as rn from candidates
  )
  select jsonb_build_object(
    'protocol', 2,
    'dotWritesEnabled', v_covered.writes_enabled and v_covered.dot_writes_enabled,
    'latestAppliedId', v_latest_applied,
    'hasMore', count(*) > v_limit,
    'nextBeforeSeq', (select n.proposal_seq from numbered n where n.rn <= v_limit order by n.rn desc limit 1),
    'proposals', coalesce(jsonb_agg(jsonb_build_object(
      'proposalSeq', n.proposal_seq,
      'proposalId', n.proposal_id,
      'status', n.status,
      'version', n.version,
      'snapshotId', n.snapshot_id,
      'snapshotObservedAt', n.snapshot_observed_at,
      'snapshotWeek', n.snapshot_week,
      'termId', n.term_id,
      'targetWeek', n.target_week,
      'summary', desk_private.dot_redact(to_jsonb(n.summary)),
      'operationCount', n.operation_count,
      'channel', n.channel,
      'createdAt', n.created_at,
      'createdBy', n.created_by,
      'saveOperationId', n.save_operation_id,
      'decisionAt', n.decision_at,
      'decidedBy', n.decided_by,
      'decisionReason', case when n.decision_reason is not null then desk_private.dot_redact(to_jsonb(n.decision_reason)) end,
      'decisionOperationId', n.decision_operation_id,
      'executedAt', n.executed_at,
      'applyEventSeq', n.apply_event_seq,
      'undoneAt', n.undone_at,
      'undoneBy', n.undone_by,
      'undoReason', case when n.undo_reason is not null then desk_private.dot_redact(to_jsonb(n.undo_reason)) end,
      'undoOperationId', n.undo_operation_id,
      'undoEventSeq', n.undo_event_seq,
      'isLatestApplied', n.proposal_id = v_latest_applied
    ) order by n.proposal_seq desc) filter (where n.rn <= v_limit), '[]'::jsonb)
  )
  into v_result from numbered n;

  return v_result;
end;
$$;
revoke all on function desk_private.desk_dot_proposals(bigint, integer) from public, anon;
grant execute on function desk_private.desk_dot_proposals(bigint, integer) to authenticated;

-- Full proposal detail RPC (computes derived stale/conflict status for pending proposals
-- and live version drift for applied proposals).
create function desk_private.desk_dot_proposal(p_proposal_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_covered desk_private.prep_coverage%rowtype;
  v_prop desk_private.prep_proposals%rowtype;
  v_now timestamptz;
  v_wk record;
  v_conflicts jsonb := '[]'::jsonb;
  v_sim jsonb;
  v_live_recorded jsonb := '{}'::jsonb;
  v_current_versions jsonb := '{}'::jsonb;
  v_latest_applied uuid;
  v_op jsonb;
  v_kv record;
  v_w text;
  v_rec_min integer;
  v_ver bigint;
  v_del boolean;
begin
  if v_uid is null then raise exception 'Authentication required' using errcode = '42501'; end if;
  perform set_config('response.headers', '[{"Cache-Control":"no-store"}]', true);
  if p_proposal_id is null then raise exception 'Invalid proposal ID' using errcode = '22023'; end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 0));
  select * into v_covered from desk_private.prep_coverage c where c.user_id = v_uid;
  if not found then return '{"protocol":1}'::jsonb; end if;

  select * into v_prop from desk_private.prep_proposals p
    where p.user_id = v_uid and p.proposal_id = p_proposal_id;
  if not found then return null; end if;

  v_now := greatest(clock_timestamp(), v_covered.last_accepted_at);
  select * into v_wk from desk_private.prep_week(v_uid, v_now);

  select p.proposal_id into v_latest_applied
  from desk_private.prep_proposals p
  where p.user_id = v_uid and p.status = 'applied'
  order by p.apply_event_seq desc limit 1;

  for v_w in select jsonb_array_elements_text(coalesce(v_prop.preview->'affectedWeeks', '[]'::jsonb)) loop
    select coalesce(sum((s.payload->>'minutes')::int), 0)::int into v_rec_min
    from public.desk_entities s
    join public.desk_entities sub on sub.user_id = s.user_id and sub.kind = 'subjects'
      and not sub.deleted and sub.id = s.payload->>'subjectId' and sub.payload->>'track' = 'school'
    where s.user_id = v_uid and s.kind = 'sessions' and not s.deleted
      and (s.payload->>'day')::date >= v_w::date
      and (s.payload->>'day')::date < (v_w::date + 7)
      and (s.payload->>'day')::date <= (v_now at time zone v_wk.timezone)::date;
    v_live_recorded := v_live_recorded || jsonb_build_object(v_w, v_rec_min);
  end loop;

  if v_prop.status = 'pending' then
    if v_prop.target_week < v_wk.week then
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
        'path', '$.targetWeek', 'reason', format('提案目标周（%s）已早于当前周（%s）。', v_prop.target_week, v_wk.week)));
    end if;
    for v_op in select value from jsonb_array_elements(v_prop.request->'operations') loop
      if v_op->>'action' = 'create' and (v_op->>'week')::date < v_wk.week then
        v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
          'path', '$.operations.week', 'reason', format('新建任务执行周（%s）已早于当前周（%s）。', v_op->>'week', v_wk.week)));
      elsif v_op->>'action' = 'reschedule' and (v_op->>'targetWeek')::date < v_wk.week then
        v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
          'path', '$.operations.targetWeek', 'reason', format('改期目标周（%s）已早于当前周（%s）。', v_op->>'targetWeek', v_wk.week)));
      end if;
    end loop;
    v_conflicts := v_conflicts || desk_private.dot_check_read_set(v_uid, v_prop.term_id, v_prop.read_set);

    if jsonb_array_length(v_conflicts) = 0 then
      begin
        v_sim := desk_private.dot_simulate_proposal(
          v_uid, v_prop.request, v_prop.snapshot_id, v_wk.week, v_wk.week, v_now, v_wk.timezone
        );
        if (v_sim->'effects') is distinct from v_prop.effects then
          v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
            'path', '$.operations', 'reason', '当前重算业务结果与已保存预览不一致。'));
        else
          v_conflicts := v_conflicts || desk_private.dot_load_conflicts(v_prop.preview, v_sim->'preview', v_wk.week);
        end if;
      exception when others then
        v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
          'path', '$.operations', 'reason', sqlerrm));
      end;
    end if;
  end if;

  if v_prop.applied_result is not null then
    for v_kv in select key from jsonb_each(coalesce(v_prop.applied_result->'postVersions', '{}'::jsonb)) loop
      select e.version, e.deleted into v_ver, v_del
      from public.desk_entities e where e.user_id = v_uid and e.kind = 'prepTasks' and e.id = v_kv.key;
      v_current_versions := v_current_versions || jsonb_build_object(
        v_kv.key, case when not found or v_del then null else v_ver end);
    end loop;
  end if;

  return jsonb_build_object(
    'protocol', 2,
    'dotWritesEnabled', v_covered.writes_enabled and v_covered.dot_writes_enabled,
    'proposalSeq', v_prop.proposal_seq,
    'proposalId', v_prop.proposal_id,
    'status', v_prop.status,
    'version', v_prop.version,
    'stale', v_prop.status = 'pending' and jsonb_array_length(v_conflicts) > 0,
    'conflicts', v_conflicts,
    'serverWeek', v_wk.week,
    'crossWeek', v_wk.week > v_prop.snapshot_week,
    'snapshotId', v_prop.snapshot_id,
    'snapshotObservedAt', v_prop.snapshot_observed_at,
    'snapshotWeek', v_prop.snapshot_week,
    'termId', v_prop.term_id,
    'targetWeek', v_prop.target_week,
    'summary', desk_private.dot_redact(to_jsonb(v_prop.summary)),
    'operationCount', v_prop.operation_count,
    'channel', v_prop.channel,
    'createdAt', v_prop.created_at,
    'createdBy', v_prop.created_by,
    'saveOperationId', v_prop.save_operation_id,
    'decisionAt', v_prop.decision_at,
    'decidedBy', v_prop.decided_by,
    'decisionReason', case when v_prop.decision_reason is not null then desk_private.dot_redact(to_jsonb(v_prop.decision_reason)) end,
    'decisionOperationId', v_prop.decision_operation_id,
    'executedAt', v_prop.executed_at,
    'applyEventSeq', v_prop.apply_event_seq,
    'undoneAt', v_prop.undone_at,
    'undoneBy', v_prop.undone_by,
    'undoReason', case when v_prop.undo_reason is not null then desk_private.dot_redact(to_jsonb(v_prop.undo_reason)) end,
    'undoOperationId', v_prop.undo_operation_id,
    'undoEventSeq', v_prop.undo_event_seq,
    'isLatestApplied', v_prop.proposal_id = v_latest_applied,
    'liveRecordedSchoolMinutes', v_live_recorded,
    'currentTaskVersions', v_current_versions,
    'request', desk_private.dot_redact(v_prop.request),
    'preview', desk_private.dot_redact(v_prop.preview),
    'effects', desk_private.dot_redact(v_prop.effects),
    'appliedResult', v_prop.applied_result,
    'undoneResult', v_prop.undone_result
  );
end;
$$;
revoke all on function desk_private.desk_dot_proposal(uuid) from public, anon;
grant execute on function desk_private.desk_dot_proposal(uuid) to authenticated;

create function desk_private.desk_dot_undo_preview(p_proposal_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_covered desk_private.prep_coverage%rowtype;
  v_prop desk_private.prep_proposals%rowtype;
  v_plan jsonb;
begin
  if v_uid is null then raise exception 'Authentication required' using errcode = '42501'; end if;
  perform set_config('response.headers', '[{"Cache-Control":"no-store"}]', true);
  if p_proposal_id is null then raise exception 'Invalid proposal ID' using errcode = '22023'; end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 0));
  select * into v_covered from desk_private.prep_coverage c where c.user_id = v_uid;
  if not found then return '{"protocol":1}'::jsonb; end if;

  select * into v_prop from desk_private.prep_proposals p
    where p.user_id = v_uid and p.proposal_id = p_proposal_id;
  if not found then
    raise exception '提案不存在或不属于当前账户。' using errcode = '22023', detail = 'DOT_PROPOSAL_MISSING';
  end if;

  v_plan := desk_private.dot_undo_plan(v_uid, v_prop, '撤销最近一次已应用提案');
  return jsonb_build_object(
    'protocol', 2,
    'proposalId', v_prop.proposal_id,
    'status', v_prop.status,
    'version', v_prop.version,
    'dotWritesEnabled', v_covered.writes_enabled and v_covered.dot_writes_enabled,
    'canUndo', (v_plan->>'canUndo')::boolean,
    'conflicts', v_plan->'conflicts',
    'items', desk_private.dot_redact(v_plan->'items')
  );
end;
$$;
revoke all on function desk_private.desk_dot_undo_preview(uuid) from public, anon;
grant execute on function desk_private.desk_dot_undo_preview(uuid) to authenticated;

create function desk_private.desk_dot_receipt(p_operation_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_rec desk_private.prep_receipts%rowtype;
begin
  if v_uid is null then raise exception 'Authentication required' using errcode = '42501'; end if;
  perform set_config('response.headers', '[{"Cache-Control":"no-store"}]', true);
  if p_operation_id is null then raise exception 'Invalid operation ID' using errcode = '22023'; end if;

  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 0));
  select * into v_rec from desk_private.prep_receipts r
    where r.user_id = v_uid and r.operation_id = p_operation_id
      and r.changes = 'null'::jsonb and r.command->>'protocol' = 'dot_v1';
  if not found then
    return jsonb_build_object('found', false, 'operationId', p_operation_id);
  end if;
  return jsonb_build_object(
    'found', true,
    'operationId', p_operation_id,
    'type', v_rec.command->>'type',
    'result', v_rec.result
  );
end;
$$;
revoke all on function desk_private.desk_dot_receipt(uuid) from public, anon;
grant execute on function desk_private.desk_dot_receipt(uuid) to authenticated;

create function public.desk_dot_preview(proposal_json text) returns jsonb
language sql security invoker set search_path = '' as $$
  select desk_private.desk_dot_preview(proposal_json);
$$;
create function public.desk_dot_command(operation_id uuid, command jsonb) returns jsonb
language sql security invoker set search_path = '' as $$
  select desk_private.desk_dot_command(operation_id, command);
$$;
create function public.desk_dot_proposals(before_seq bigint, page_size integer) returns jsonb
language sql security invoker set search_path = '' as $$
  select desk_private.desk_dot_proposals(before_seq, page_size);
$$;
create function public.desk_dot_proposal(proposal_id uuid) returns jsonb
language sql security invoker set search_path = '' as $$
  select desk_private.desk_dot_proposal(proposal_id);
$$;
create function public.desk_dot_undo_preview(proposal_id uuid) returns jsonb
language sql security invoker set search_path = '' as $$
  select desk_private.desk_dot_undo_preview(proposal_id);
$$;
create function public.desk_dot_receipt(operation_id uuid) returns jsonb
language sql security invoker set search_path = '' as $$
  select desk_private.desk_dot_receipt(operation_id);
$$;

revoke all on function
  public.desk_dot_preview(text),
  public.desk_dot_command(uuid, jsonb),
  public.desk_dot_proposals(bigint, integer),
  public.desk_dot_proposal(uuid),
  public.desk_dot_undo_preview(uuid),
  public.desk_dot_receipt(uuid)
from public, anon;

grant execute on function
  public.desk_dot_preview(text),
  public.desk_dot_command(uuid, jsonb),
  public.desk_dot_proposals(bigint, integer),
  public.desk_dot_proposal(uuid),
  public.desk_dot_undo_preview(uuid),
  public.desk_dot_receipt(uuid)
to authenticated;

commit;
