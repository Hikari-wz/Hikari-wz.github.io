begin;

create function desk_private.prep_require_target(p_uid uuid,p_task jsonb,p_week date) returns void
language plpgsql set search_path = '' as $$
begin
  if (p_week is not null and (p_task->>'week')::date < p_week) or not exists(
    select 1 from public.desk_entities t
    join public.desk_entities s on s.user_id=t.user_id and s.kind='subjects'
      and s.id=p_task->>'courseId' and not s.deleted and s.payload->>'track'='school'
      and not coalesce((s.payload->>'archived')::boolean,false)
    where t.user_id=p_uid and t.kind='terms' and t.id=p_task->>'termId' and not t.deleted
      and not coalesce((t.payload->>'archived')::boolean,false)
      and t.payload->'courses' @> jsonb_build_array(jsonb_build_object('subjectId',s.id))
      and (p_task->>'week')::date <= (t.payload->>'through')::date
      and (p_task->>'week')::date+6 >= (t.payload->>'from')::date
  ) then raise exception '目标周或课程当前不可安排。' using errcode='22023';
  end if;
end;
$$;

-- Match Academic weeklyRecords for a newly inserted session. Only a currently
-- pending proposal whose frozen evidence window includes this school session
-- can be invalidated here. The caller never supplies adjustment changes.
create function desk_private.timer_academic_changes(
  p_uid uuid,p_session jsonb,p_zone text,p_accepted timestamptz
) returns jsonb
language sql set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'kind','adjustments','id',a.id,'ordinal',a.ordinal,'expected',a.version,'deleted',false,
    'payload',a.payload || jsonb_build_object('state','invalid','endedAt',time.accepted_ms,
      'reason','确认所依据的配置、课次或成果已变化，请重新确认。')
  ) order by a.id),'[]'::jsonb)
  from public.desk_entities a
  cross join lateral (select floor(extract(epoch from p_accepted)*1000)::bigint as accepted_ms) time
  where a.user_id=p_uid and a.kind='adjustments' and not a.deleted and a.payload->>'state'='pending'
    and a.payload#>>'{proposal,inputWeek}'=to_char(date_trunc('week',(p_session->>'day')::date::timestamp),'YYYY-MM-DD')
    and case when jsonb_typeof(a.payload#>'{proposal,asOf}')='number' then
      case when (a.payload#>>'{proposal,asOf}')::numeric between 0 and 253370764800000 then
        (p_session->>'day')::date <=
          (to_timestamp((a.payload#>>'{proposal,asOf}')::double precision/1000) at time zone p_zone)::date
      else false end
      else false end
    and case when jsonb_typeof(a.payload#>'{proposal,effectiveAt}')='number'
      then time.accepted_ms < (a.payload#>>'{proposal,effectiveAt}')::numeric
      else false end
    and exists(select 1 from public.desk_entities s where s.user_id=p_uid and s.kind='subjects'
      and not s.deleted and s.id=p_session->>'subjectId' and s.payload->>'track'='school');
$$;
revoke all on function desk_private.timer_academic_changes(uuid,jsonb,text,timestamptz) from public,anon,authenticated;

create function desk_private.desk_commit_v2(operation_id uuid,changes jsonb,command jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  covered desk_private.prep_coverage%rowtype;
  receipt desk_private.prep_receipts%rowtype;
  accepted timestamptz;
  wk record;
  op_type text := command->>'type';
  item jsonb;
  action jsonb;
  selections jsonb;
  selected jsonb;
  commands jsonb := coalesce(command->'actions','[]'::jsonb);
  normalized jsonb := '[]';
  raw_changes jsonb := changes;
  skipped jsonb := '[]';
  event_records jsonb := '[]';
  result jsonb;
  before_row public.desk_entities%rowtype;
  old_timer public.desk_entities%rowtype;
  before_task jsonb;
  next_task jsonb;
  old_state jsonb;
  new_state jsonb;
  task_id text;
  action_name text;
  task_reason text;
  allowed text[];
  old_zone text;
  session_change jsonb;
  timer_change jsonb;
  idx integer := 0;
  batch_seq bigint;
  tail numeric;
  skip_reason text;
  members jsonb;
  fingerprint text;
begin
  if uid is null then raise exception 'Authentication required' using errcode='42501'; end if;
  if operation_id is null or jsonb_typeof(changes) is distinct from 'array' or
     jsonb_typeof(command) is distinct from 'object' or op_type is null then
    raise exception 'Invalid v2 request' using errcode='22023';
  end if;
  if jsonb_array_length(changes) not between 1 and 100000 then
    raise exception 'Invalid v2 changes' using errcode='22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(uid::text,0));
  select * into covered from desk_private.prep_coverage c where c.user_id=uid;
  if not found then raise exception 'Rolling Prep protocol is not enabled' using errcode='22023'; end if;
  select * into receipt from desk_private.prep_receipts r where r.user_id=uid and r.operation_id=desk_commit_v2.operation_id;
  if found then
    if receipt.changes is distinct from changes or receipt.command is distinct from command then
      raise exception 'Operation ID reused with a different request' using errcode='22023';
    end if;
    return receipt.result;
  end if;
  if exists(select 1 from public.desk_operations o where o.user_id=uid and o.id=operation_id) then
    raise exception 'Operation ID belongs to protocol v1' using errcode='22023';
  end if;

  accepted := greatest(clock_timestamp(),covered.last_accepted_at);
  batch_seq := covered.last_seq+1;
  select * into wk from desk_private.prep_week(uid,accepted);
  select payload->>'timezone' into old_zone from public.desk_entities
    where user_id=uid and kind='settings' and id='current' and not deleted;

  case op_type
    when 'business' then allowed := array['type'];
    when 'manual' then allowed := array['type','actions'];
    when 'import' then allowed := array['type','actions'];
    when 'restore' then allowed := array['type','actions'];
    when 'timerFinish' then allowed := array['type','selections'];
    else raise exception 'Unknown v2 command' using errcode='22023';
  end case;
  if command-allowed <> '{}'::jsonb or jsonb_typeof(commands) is distinct from 'array' then
    raise exception 'Invalid v2 command fields' using errcode='22023';
  end if;
  if exists(select 1 from jsonb_array_elements(changes) c
    where jsonb_typeof(c) is distinct from 'object'
      or jsonb_typeof(c->'kind') is distinct from 'string'
      or jsonb_typeof(c->'id') is distinct from 'string'
      or jsonb_typeof(c->'deleted') is distinct from 'boolean'
      or not (c ?& array['payload','ordinal','expected'])
      or (c->'expected' <> 'null'::jsonb and
        (jsonb_typeof(c->'expected') <> 'number' or c->>'expected' !~ '^[1-9][0-9]{0,15}$'))
      or jsonb_typeof(c->'ordinal') is distinct from 'number'
      or c->>'ordinal' !~ '^[0-9]{1,9}$'
      or not c->>'kind'=any(array['settings','timer','academic','versions','subjects','exams','plans',
        'sessions','reviews','terms','assessments','results','materials','adjustments','prepTasks','prepMaterials'])
  ) or exists(select 1 from jsonb_array_elements(changes) c group by c->>'kind',c->>'id' having count(*)>1) then
    raise exception 'Invalid v2 change' using errcode='22023';
  end if;
  if exists(select 1 from jsonb_array_elements(changes) c
    where op_type in ('manual','import') and c->>'kind' <> 'prepTasks')
  then raise exception 'Prep command cannot change other business rows' using errcode='22023';
  end if;

  if op_type='timerFinish' then
    selections := command->'selections';
    if jsonb_typeof(selections) is distinct from 'array' or jsonb_array_length(changes) <> 2
       or jsonb_array_length(selections)>500
       or exists(select 1 from jsonb_array_elements(selections) s
         where jsonb_typeof(s) is distinct from 'object' or s-array['id','expected']<>'{}'::jsonb
         or jsonb_typeof(s->'id') is distinct from 'string' or s->>'id' !~ '^[A-Za-z0-9_-]{1,100}$'
         or jsonb_typeof(s->'expected') is distinct from 'number' or s->>'expected' !~ '^[1-9][0-9]{0,15}$')
       or exists(select 1 from jsonb_array_elements(selections) s group by s->>'id' having count(*)>1)
    then raise exception 'Invalid timer finish selections' using errcode='22023'; end if;
    select c into timer_change from jsonb_array_elements(changes) c where c->>'kind'='timer' and c->>'id'='current';
    select c into session_change from jsonb_array_elements(changes) c where c->>'kind'='sessions';
    if timer_change is null or session_change is null or (timer_change->>'deleted')::boolean
      or (session_change->>'deleted')::boolean or timer_change->'payload'<>'null'::jsonb
      or session_change->'expected'<>'null'::jsonb
    then raise exception 'Invalid timer settlement' using errcode='22023'; end if;
    select * into old_timer from public.desk_entities e
      where e.user_id=uid and e.kind='timer' and e.id='current' and not e.deleted;
    if not found or old_timer.version is distinct from (timer_change->>'expected')::bigint
      or old_timer.payload='null'::jsonb then
      raise exception 'Timer changed' using errcode='40001';
    end if;
    item := session_change->'payload';
    if jsonb_typeof(item) is distinct from 'object' or item-array['id','day','subjectId','minutes','quality','note'] <> '{}'::jsonb
      or session_change->>'id' is distinct from old_timer.payload->>'id'
      or item->>'id' is distinct from session_change->>'id'
      or jsonb_typeof(item->'day') is distinct from 'string'
      or item->>'day' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      or jsonb_typeof(item->'minutes') is distinct from 'number' or item->>'minutes' !~ '^[0-9]{1,4}$'
      or (item->>'minutes')::int not between 1 and 1440
      or jsonb_typeof(item->'note') is distinct from 'string' or length(item->>'note')>10000
      or not exists(select 1 from public.desk_entities s where s.user_id=uid
        and s.kind='subjects' and not s.deleted and s.id=item->>'subjectId'
        and (s.id=old_timer.payload->>'subjectId' or not coalesce((s.payload->>'archived')::boolean,false))
        and (item->>'quality'='' or (item->>'quality')=any(case when s.payload->>'track'='project'
          then array['完成功能或阶段目标','调试、修复与改进','设计、研究与探索']
          else array['能够独立应用','借助提示完成','仍需继续学习'] end)))
    then raise exception 'Invalid timer session' using errcode='22023'; end if;
    begin
      if (item->>'day')::date > (accepted at time zone old_zone)::date or
         (item->>'day')::date < date '1900-01-01' then
        raise exception 'Invalid timer day' using errcode='22023';
      end if;
    exception when datetime_field_overflow or invalid_datetime_format then
      raise exception 'Invalid timer day' using errcode='22023';
    end;
    raw_changes := raw_changes || desk_private.timer_academic_changes(uid,item,old_zone,accepted);
    for selected in select value from jsonb_array_elements(selections) loop
      select * into before_row from public.desk_entities e
        where e.user_id=uid and e.kind='prepTasks' and e.id=selected->>'id';
      skip_reason := case
        when not covered.writes_enabled then 'paused'
        when not found or before_row.deleted then 'missing'
        when coalesce(before_row.payload->>'disposition','active')<>'active' then 'terminal'
        when (before_row.payload->>'done')::boolean then 'done'
        when before_row.payload->>'courseId'<>item->>'subjectId' or
          (before_row.payload->>'week')::date<>date_trunc('week',(item->>'day')::date::timestamp)::date then 'scope'
        when before_row.version<>(selected->>'expected')::bigint then 'changed'
      end;
      if skip_reason is not null then
        skipped := skipped || jsonb_build_array(jsonb_build_object('id',selected->>'id','reason',skip_reason));
        continue;
      end if;
      raw_changes := raw_changes || jsonb_build_array(jsonb_build_object(
        'kind','prepTasks','id',before_row.id,'expected',before_row.version,'ordinal',before_row.ordinal,
        'deleted',false,'payload',before_row.payload || '{"done":true}'::jsonb));
      commands := commands || jsonb_build_array(jsonb_build_object(
        'id',before_row.id,'expected',before_row.version,'action','complete'));
    end loop;
  end if;

  if exists(select 1 from jsonb_array_elements(commands) a
    where jsonb_typeof(a) is distinct from 'object' or a-array['id','expected','action','reason','members','targetExpected']<>'{}'::jsonb
      or jsonb_typeof(a->'id') is distinct from 'string' or not (a ? 'expected')
      or jsonb_typeof(a->'action') is distinct from 'string'
      or (a ? 'reason' and (jsonb_typeof(a->'reason')<>'string' or length(btrim(a->>'reason')) not between 1 and 500))
      or (a ? 'members' and a->>'action'<>'reorder')
      or (a ? 'targetExpected' and a->>'action'<>'merge')) or
    exists(select 1 from jsonb_array_elements(commands) a group by a->>'id' having count(*)>1) or
    jsonb_array_length(commands)<>(select count(*) from jsonb_array_elements(raw_changes) c where c->>'kind'='prepTasks')
  then raise exception 'Prep commands must match task changes' using errcode='22023'; end if;

  for item in select value from jsonb_array_elements(raw_changes) loop
    if item->>'kind'<>'prepTasks' then
      if item->>'kind'='settings' and (item->>'deleted')::boolean then
        raise exception 'Cannot delete covered settings' using errcode='22023';
      end if;
      normalized := normalized || jsonb_build_array(item);
      continue;
    end if;
    task_id := item->>'id';
    select a into action from jsonb_array_elements(commands) a where a->>'id'=task_id;
    action_name := action->>'action';
    task_reason := action->>'reason';
    if action is null or action->'expected' is distinct from item->'expected' or
       (item->>'deleted')::boolean or op_type='business' or
       (op_type='import' and action_name<>'create') or
       (op_type='restore' and action_name not in ('create','edit')) then
      raise exception 'Task change does not match a permitted action' using errcode='22023';
    end if;

    select * into before_row from public.desk_entities e where e.user_id=uid and e.kind='prepTasks' and e.id=task_id;
    before_task := before_row.payload;
    if before_row.deleted or before_row.version is distinct from (item->>'expected')::bigint then
      raise exception 'Task changed or deleted: %',task_id using errcode='40001';
    end if;
    next_task := item->'payload';
    if not desk_private.valid_prep_payload('prepTasks',task_id,next_task)
      or next_task-array['id','courseId','termId','week','title','notes','done','position','sourceKey',
        'originalWeek','originBasis','disposition','reason','mergedInto','estimateMinutes'] <> '{}'::jsonb
      or (next_task ? 'estimateMinutes' and
        (jsonb_typeof(next_task->'estimateMinutes')<>'number' or next_task->>'estimateMinutes' !~ '^[1-9][0-9]{0,4}$'
         or (next_task->>'estimateMinutes')::numeric>10080)) then
      raise exception 'Invalid Prep task payload' using errcode='22023';
    end if;
    old_state := desk_private.prep_state(before_task);
    fingerprint := null;

    if before_task is null then
      if action_name<>'create' or next_task ?| array['originalWeek','originBasis']
        or (op_type<>'restore' and next_task ?| array['disposition','reason','mergedInto'])
        or (op_type='manual' and ((next_task->>'done')::boolean or next_task ? 'sourceKey')) or
        (op_type='import' and not (next_task ? 'sourceKey')) then
        raise exception 'Invalid task creation' using errcode='22023';
      end if;
      if op_type='restore' then
        if (next_task ? 'disposition' and coalesce(next_task->>'disposition','') not in ('active','archived','merged'))
          or (coalesce(next_task->>'disposition','active')='active' and next_task ?| array['reason','mergedInto'])
          or (next_task->>'disposition' in ('archived','merged') and (
            (next_task->>'done')::boolean or jsonb_typeof(next_task->'reason') is distinct from 'string'
            or length(btrim(next_task->>'reason')) not between 1 and 500
            or (next_task->>'disposition'='archived' and next_task ? 'mergedInto')
            or (next_task->>'disposition'='merged' and
              (jsonb_typeof(next_task->'mergedInto') is distinct from 'string' or next_task->>'mergedInto'=task_id))
          )) then raise exception 'Invalid restored task disposition' using errcode='22023'; end if;
      end if;
      if op_type<>'restore' then perform desk_private.prep_require_target(uid,next_task,null); end if;
      if next_task ? 'sourceKey' then
        fingerprint := desk_private.prep_fingerprint(next_task->>'title');
      end if;
      if op_type='import' and next_task->>'sourceKey' ~ '^prep-w[1-9][0-9]*-[a-z0-9]+$' and (
        exists(select 1 from desk_private.prep_events e where e.user_id=uid and e.term_id=next_task->>'termId'
          and e.course_id=next_task->>'courseId' and e.after_state->>'originalWeek'=next_task->>'week'
          and e.initial_title_fingerprint=fingerprint)
        or exists(select 1 from public.desk_entities e where e.user_id=uid and e.kind='prepTasks' and not e.deleted
          and e.payload->'termId'=next_task->'termId' and e.payload->'courseId'=next_task->'courseId'
          and e.payload->'week'=next_task->'week' and desk_private.prep_fingerprint(e.payload->>'title')=fingerprint)
        or exists(select 1 from jsonb_array_elements(event_records) e
          where e->'after'->'termId'=next_task->'termId' and e->'after'->'courseId'=next_task->'courseId'
          and e->'after'->'week'=next_task->'week' and e->>'fingerprint'=fingerprint)
      ) then raise exception '已有同一周的来源任务，请重新预览导入。' using errcode='40001'; end if;
      next_task := next_task || jsonb_build_object('originalWeek',next_task->>'week',
        'originBasis',case when op_type='restore' then 'observed' else 'created' end,
        'disposition',coalesce(next_task->>'disposition','active'));
    else
      if coalesce(before_task->>'disposition','active')<>'active'
        or (op_type='restore' and (before_task->>'done')::boolean) then
        raise exception 'Protected Prep task' using errcode='22023';
      end if;
      if (before_task->>'done')::boolean and action_name<>'reopen' then
        raise exception 'Completed tasks are protected' using errcode='22023';
      end if;
      if (item->>'ordinal')::int<>before_row.ordinal then
        raise exception 'Existing entity ordinal cannot change' using errcode='22023';
      end if;
      case action_name
        when 'edit' then allowed := array['title','notes','estimateMinutes'];
        when 'reschedule' then
          allowed := array['week','position'];
          if next_task->'week'=before_task->'week' or task_reason is null then
            raise exception 'Reschedule requires a new week and reason' using errcode='22023';
          end if;
          perform desk_private.prep_require_target(uid,next_task,wk.week);
        when 'complete' then
          allowed := array['done'];
          if next_task->'done'<>'true'::jsonb then raise exception 'Invalid completion' using errcode='22023'; end if;
        when 'reopen' then
          allowed := array['done'];
          if before_task->'done'<>'true'::jsonb or next_task->'done'<>'false'::jsonb then
            raise exception 'Invalid reopening' using errcode='22023';
          end if;
        when 'archive' then allowed := array['disposition','reason'];
        when 'merge' then allowed := array['disposition','reason','mergedInto'];
        when 'reorder' then
          allowed := array['position'];
          select coalesce(jsonb_object_agg(e.id,e.version),'{}') into members
          from public.desk_entities e where e.user_id=uid and e.kind='prepTasks' and not e.deleted
            and e.payload->'week'=before_task->'week' and e.payload->'courseId'=before_task->'courseId'
            and e.payload->'termId'=before_task->'termId' and coalesce(e.payload->>'disposition','active')='active';
          if members is distinct from action->'members' then
            raise exception 'Prep sort group changed' using errcode='40001';
          end if;
        else raise exception 'Unknown task action' using errcode='22023';
      end case;
      if next_task-allowed is distinct from before_task-allowed or next_task=before_task then
        raise exception 'Unexpected fields or no changes for task action' using errcode='22023';
      end if;
      if action_name in ('archive','merge') and
         (next_task->>'disposition' is distinct from case action_name when 'archive' then 'archived' else 'merged' end
          or next_task->>'reason' is distinct from task_reason or task_reason is null
          or (action_name='merge' and (jsonb_typeof(next_task->'mergedInto') is distinct from 'string'
            or next_task->>'mergedInto'=task_id))) then
        raise exception 'Invalid terminal action' using errcode='22023';
      end if;
      if action_name='merge' then
        if jsonb_typeof(action->'targetExpected') is distinct from 'number'
          or action->>'targetExpected' !~ '^[1-9][0-9]{0,15}$' then
          raise exception 'Merge requires the target version' using errcode='22023';
        end if;
        if not exists(select 1 from public.desk_entities target where target.user_id=uid
          and target.kind='prepTasks' and not target.deleted and target.id=next_task->>'mergedInto'
          and target.version=(action->>'targetExpected')::bigint) then
          raise exception 'Merge target changed' using errcode='40001';
        end if;
      end if;
      next_task := next_task || jsonb_build_object('originalWeek',old_state->'originalWeek',
        'originBasis',old_state->'originBasis','disposition',coalesce(next_task->>'disposition','active'));
    end if;
    if action_name in ('create','reschedule') and next_task->>'disposition'='active' then
      select coalesce(max(pos),-1) into tail from (
        select (e.payload->>'position')::numeric as pos from public.desk_entities e
          where e.user_id=uid and e.kind='prepTasks' and not e.deleted
            and e.payload->'week'=next_task->'week' and e.payload->'termId'=next_task->'termId'
            and e.payload->'courseId'=next_task->'courseId' and coalesce(e.payload->>'disposition','active')='active'
        union all
        select (n->'payload'->>'position')::numeric from jsonb_array_elements(normalized) n
          where n->>'kind'='prepTasks' and n->'payload'->'week'=next_task->'week'
            and n->'payload'->'termId'=next_task->'termId' and n->'payload'->'courseId'=next_task->'courseId'
            and n->'payload'->>'disposition'='active'
      ) positions;
      if op_type='restore' then next_task := next_task || jsonb_build_object('position',tail+1);
      elsif (next_task->>'position')::numeric<>tail+1 then
        raise exception 'Prep destination order changed' using errcode='40001';
      end if;
    end if;
    new_state := desk_private.prep_state(next_task);
    event_records := event_records || jsonb_build_array(jsonb_build_object(
      'id',task_id,'action',case when op_type in ('import','restore','timerFinish') then op_type else action_name end,
      'reason',task_reason,'before',old_state,'after',new_state,'version',before_row.version,
      'fingerprint',fingerprint,
      'fields',(select coalesce(jsonb_agg(k order by k),'[]') from jsonb_object_keys(next_task||coalesce(before_task,'{}')) k
        where next_task->k is distinct from before_task->k)));
    normalized := normalized || jsonb_build_array(item || jsonb_build_object('payload',next_task));
  end loop;

  -- Detect stale versions and invalid commands even during a write pause.
  -- This marker is only returned for a request that reached the mutation gate.
  if not covered.writes_enabled and exists(
    select 1 from jsonb_array_elements(changes) c where c->>'kind'='prepTasks'
  ) then raise exception '备考写入已暂停。待同步操作会保留，恢复后可按原请求重试。'
    using errcode='55000',detail='ROLLING_PREP_WRITES_PAUSED'; end if;
  perform desk_private.desk_commit_core(operation_id,normalized);

  -- Sources must point directly to an active task in the same group. New links
  -- additionally require an incomplete target, while existing targets may finish.
  if exists(select 1 from public.desk_entities e left join public.desk_entities t
    on t.user_id=e.user_id and t.kind='prepTasks' and t.id=e.payload->>'mergedInto'
    where e.user_id=uid and e.kind='prepTasks' and not e.deleted and e.payload->>'disposition'='merged'
    and (t.id is null or t.deleted or coalesce(t.payload->>'disposition','active')<>'active'
      or t.payload->'termId'<>e.payload->'termId' or t.payload->'courseId'<>e.payload->'courseId'
      or ((t.payload->>'done')::boolean and exists(select 1 from jsonb_array_elements(event_records) ev
        where ev->>'id'=e.id and ev->>'action'='merge')))) then
    raise exception 'Invalid merged target or incoming merge reference' using errcode='22023';
  end if;
  if exists(
    select 1 from jsonb_array_elements(commands) action_item
    join public.desk_entities e on e.user_id=uid and e.kind='prepTasks' and e.id=action_item->>'id'
    join public.desk_entities other on other.user_id=uid and other.kind='prepTasks' and other.id<>e.id
      and not other.deleted and coalesce(other.payload->>'disposition','active')='active'
      and other.payload->'termId'=e.payload->'termId' and other.payload->'courseId'=e.payload->'courseId'
      and other.payload->'week'=e.payload->'week' and other.payload->'position'=e.payload->'position'
    where action_item->>'action'='reorder'
  ) then raise exception 'Prep sort positions collide' using errcode='22023'; end if;

  for item in select value from jsonb_array_elements(event_records) loop
    old_state := nullif(item->'before','null'::jsonb);
    new_state := item->'after';
    insert into desk_private.prep_events (user_id,seq,item_index,operation_id,task_id,term_id,course_id,
      action,reason,accepted_at,planning_timezone,before_version,after_version,before_state,after_state,
      changed_fields,rolled_out_from_week,initial_title_fingerprint)
    values (uid,batch_seq,idx,operation_id,item->>'id',new_state->>'termId',new_state->>'courseId',
      item->>'action',item->>'reason',accepted,wk.timezone,(item->>'version')::bigint,
      coalesce((item->>'version')::bigint,0)+1,old_state,new_state,
      array(select jsonb_array_elements_text(item->'fields')),case
        when (old_state->>'week')::date=wk.week and old_state->'week'<>new_state->'week' then wk.week end,item->>'fingerprint');
    idx := idx+1;
  end loop;
  if desk_private.prep_capture_timezone(uid,operation_id,batch_seq,idx,
      accepted,wk.timezone,old_zone,wk.ends_at) then idx := idx+1; end if;
  update desk_private.prep_coverage set last_seq=case when idx>0 then batch_seq else last_seq end,
    last_accepted_at=accepted where user_id=uid;
  result := jsonb_build_object('operationId',operation_id,'acceptedAt',accepted,'skipped',skipped,
    'eventSeq',case when idx>0 then batch_seq end);
  insert into desk_private.prep_receipts values(uid,operation_id,changes,command,result);
  return result;
end;
$$;

revoke all on function desk_private.prep_require_target(uuid,jsonb,date) from public, anon, authenticated;
revoke all on function desk_private.desk_commit_v2(uuid,jsonb,jsonb) from public, anon;
grant execute on function desk_private.desk_commit_v2(uuid,jsonb,jsonb) to authenticated;

create function public.desk_commit_v2(operation_id uuid,changes jsonb,command jsonb) returns jsonb
language sql security invoker set search_path = '' as $$
  select desk_private.desk_commit_v2(operation_id,changes,command);
$$;
revoke all on function public.desk_commit_v2(uuid,jsonb,jsonb) from public, anon;
grant execute on function public.desk_commit_v2(uuid,jsonb,jsonb) to authenticated;

commit;
