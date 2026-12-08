begin;

create table desk_private.dot_snapshots (
  user_id uuid not null references auth.users(id) on delete cascade,
  id uuid not null default gen_random_uuid(),
  observed_at timestamptz not null,
  expires_at timestamptz not null,
  term_id text not null,
  target_week date not null,
  manifest jsonb not null,
  primary key(user_id,id)
);
create index dot_snapshots_expiry on desk_private.dot_snapshots(user_id,expires_at);
alter table desk_private.dot_snapshots enable row level security;
revoke all on desk_private.dot_snapshots from public,anon,authenticated;

create function desk_private.dot_redact(value jsonb) returns jsonb
language plpgsql immutable set search_path='' as $$
declare
  result jsonb;
begin
  case jsonb_typeof(value)
    when 'object' then
      select coalesce(jsonb_object_agg(k,case when k='fingerprint' then '""'::jsonb
        when k in ('id','subjectId','courseId','termId','sessionId','examId','currentTerm','otherId',
          'school','archived','mergedInto') then v
        else desk_private.dot_redact(v) end),'{}') into result from jsonb_each(value) item(k,v);
    when 'array' then
      select coalesce(jsonb_agg(desk_private.dot_redact(v) order by i),'[]') into result
        from jsonb_array_elements(value) with ordinality item(v,i);
    when 'string' then
      result := to_jsonb(regexp_replace(value#>>'{}',
        '(?:[a-z][a-z0-9+.-]*://|www[.])[^[:space:]<>"，。；）]+|Bearer[[:space:]]+[a-z0-9._~+/-]+=*|eyJ[a-z0-9_-]+[.][a-z0-9_-]+[.][a-z0-9_-]+|(?:sb_(?:secret|publishable)_|sk-|gh[pousr]_|github_pat_)[a-z0-9_-]+',
        '[省略]','gi'));
    else result := value;
  end case;
  return result;
end;
$$;
revoke all on function desk_private.dot_redact(jsonb) from public,anon,authenticated;

create function desk_private.dot_execution(p_uid uuid,p_term text,p_week date,
  p_start timestamptz,p_end timestamptz,p_now timestamptz) returns jsonb
language sql stable set search_path='' as $$
  with opening as (
    select distinct on(e.task_id) e.task_id,e.after_state
    from desk_private.prep_events e where e.user_id=p_uid and e.term_id=p_term
      and e.accepted_at<p_start order by e.task_id,e.seq desc,e.item_index desc
  ), relevant as (
    select o.task_id,0::bigint as seq,0 as item_index,o.after_state as state,
      case when o.after_state->>'done'='true' then 'done' else 'open' end as outcome
    from opening o where o.after_state->>'week'=p_week::text and o.after_state->>'disposition'='active'
    union all
    select e.task_id,e.seq,e.item_index,e.after_state,
      case when e.after_state->>'disposition'='voided' then 'voided'
        when e.after_state->>'week'=p_week::text and e.after_state->>'disposition'='active'
          then case when e.after_state->>'done'='true' then 'done' else 'open' end
        when e.after_state->>'disposition' in ('archived','merged') then e.after_state->>'disposition'
        when e.before_state->>'done'='true' then 'done' else 'moved' end
    from desk_private.prep_events e where e.user_id=p_uid and e.term_id=p_term
      and e.accepted_at>=p_start and e.accepted_at<p_end and e.accepted_at<=p_now
      and (e.after_state->>'disposition'='voided'
        or (e.after_state->>'week'=p_week::text and e.after_state->>'disposition'='active')
        or (e.before_state->>'week'=p_week::text and e.before_state->>'disposition'='active'))
  ), final as (
    select distinct on(task_id) * from relevant order by task_id,seq desc,item_index desc
  ), totals as (
    select state->>'courseId' as course,count(*) as total,
      count(*) filter(where outcome='done') as done,
      count(*) filter(where outcome='moved') as moved,
      count(*) filter(where outcome='archived') as archived,
      count(*) filter(where outcome='merged') as merged
    from final where outcome<>'voided' group by state->>'courseId'
  )
  select coalesce(jsonb_agg(jsonb_build_object('courseId',course,'total',total,'done',done,
    'moved',moved,'archived',archived,'merged',merged) order by course),'[]'::jsonb) from totals
$$;
revoke all on function desk_private.dot_execution(uuid,text,date,timestamptz,timestamptz,timestamptz)
  from public,anon,authenticated;

create function desk_private.desk_dot_read(term_id text,target_week date,bind boolean) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  uid uuid := auth.uid();
  status jsonb;
  observed timestamptz;
  selected text;
  target date;
  current_week date;
  earliest date;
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
  if uid is null then raise exception 'Authentication required' using errcode='42501'; end if;
  perform set_config('response.headers','[{"Cache-Control":"no-store"}]',true);
  perform pg_advisory_xact_lock(hashtextextended(uid::text,0));
  status := desk_private.desk_prep_status();
  if status->>'protocol' is distinct from '2' then return '{"protocol":1}'::jsonb; end if;
  observed := (status->>'serverNow')::timestamptz;
  current_week := (status->>'week')::date;
  target := coalesce(target_week,current_week+7);
  if not bind and target<current_week and extract(isodow from target)=1 then target := current_week+7; end if;
  if bind is null or extract(isodow from target)<>1 or target<current_week then
    raise exception 'Invalid Dot planning week' using errcode='22023';
  end if;
  if term_id is null then
    select nullif(e.payload->>'currentTerm','') into selected from public.desk_entities e
      where e.user_id=uid and e.kind='academic' and e.id='current' and not e.deleted;
    if selected is null then
      select e.id into selected from public.desk_entities e where e.user_id=uid and e.kind='terms' and not e.deleted
        order by coalesce((e.payload->>'archived')::boolean,false),e.ordinal,e.id limit 1;
    end if;
  else
    selected := term_id;
  end if;
  if selected is not null and not exists(select 1 from public.desk_entities e
    where e.user_id=uid and e.kind='terms' and e.id=selected and not e.deleted)
  then raise exception 'Unknown Dot term' using errcode='22023'; end if;
  if bind and selected is null then raise exception 'Dot planning requires a term' using errcode='22023'; end if;
  earliest := current_week-42;
  delete from desk_private.dot_snapshots d where d.user_id=uid and d.expires_at<=observed;

  -- The existing Desk snapshot remains untouched. Dot projects only one term
  -- of Prep, bounds Study observations and omits material URLs and session notes.
  with scope as (
    select e.* from public.desk_entities e where e.user_id=uid
      and (e.kind not in ('prepTasks','prepMaterials','materials','results','assessments','adjustments','sessions','plans','reviews')
        or (e.kind in ('prepTasks','results','assessments') and e.payload->>'termId'=selected)
        or (e.kind='adjustments' and e.payload#>>'{proposal,termId}'=selected
          and (e.payload#>>'{proposal,week}' between earliest::text and (current_week+7)::text
            or e.payload#>>'{proposal,week}'=target::text))
        or (e.kind in ('plans','reviews') and (e.id between earliest::text and (current_week+7)::text or e.id=target::text))
        or (e.kind='sessions' and (e.payload->>'day' between earliest::text and (current_week+6)::text
          or exists(select 1 from public.desk_entities r where r.user_id=uid and r.kind='results' and not r.deleted
            and r.payload->>'termId'=selected and r.payload->>'sessionId'=e.id))))
  )
  select coalesce(jsonb_agg(jsonb_build_object('kind',kind,'id',id,'ordinal',ordinal,'version',version,
    'deleted',false,'payload',case when kind='sessions' then payload||'{"note":""}'::jsonb
      else desk_private.dot_redact(payload) end)
    order by kind,id) filter(where not deleted),'[]'::jsonb),
    coalesce(jsonb_agg(jsonb_build_object('kind',kind,'id',id,'version',version,'deleted',deleted,
      'courseId',case when kind='prepTasks' then payload->>'courseId' else payload->>'subjectId' end,
      'week',case when kind='prepTasks' then payload->>'week' end) order by kind,id),'[]'::jsonb)
  into rows,version_index from scope;
  if octet_length(rows::text)+octet_length(version_index::text)>64*1024*1024 then
    return status||jsonb_build_object('tooLarge',true,'termId',selected);
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('id',e.id,'name',desk_private.dot_redact(e.payload->'name'),
    'kind',e.payload->>'kind','courseId',e.payload->>'courseId') order by e.id),'[]'::jsonb)
  into materials from public.desk_entities e where e.user_id=uid and not e.deleted
    and e.kind='prepMaterials' and e.payload->>'termId'=selected;

  select * into week_cursor from desk_private.prep_week(uid,observed);
  for i in 0..3 loop
    if current_week-i*7 < (status->>'initialWeek')::date then
      stats := jsonb_build_array(jsonb_build_object('week',current_week-i*7,'coverage','unknown','courses',null)) || stats;
    else
      stats := jsonb_build_array(jsonb_build_object('week',week_cursor.week,
        'start',week_cursor.starts_at,'end',week_cursor.ends_at,
        'coverage',case when week_cursor.starts_at<(status->>'startedAt')::timestamptz then 'partial' else 'full' end,
        'courses',desk_private.dot_execution(uid,selected,week_cursor.week,week_cursor.starts_at,week_cursor.ends_at,observed))) || stats;
      if i<3 and week_cursor.week>(status->>'initialWeek')::date then
        select * into week_cursor from desk_private.prep_week(uid,week_cursor.starts_at-interval '1 microsecond');
      end if;
    end if;
  end loop;
  select coalesce(jsonb_agg(to_jsonb(change_summary) order by change_summary.week,change_summary.action),'[]'::jsonb)
  into summaries from (
    select (span->>'week')::date as week,e.action,count(*) as count
    from desk_private.prep_events e cross join jsonb_array_elements(stats) span where e.user_id=uid and e.term_id=selected
      and e.accepted_at>=(span->>'start')::timestamptz and e.accepted_at<(span->>'end')::timestamptz and e.accepted_at<=observed and e.action<>'baseline'
    group by 1,2
  ) change_summary;
  response := status||jsonb_build_object('termId',selected,'targetWeek',target,'windowStart',earliest,
    'rows',rows,'versions',version_index,'materials',materials,'historyStats',stats,'historySummary',summaries);
  if octet_length(response::text)+128>64*1024*1024 then
    return status||jsonb_build_object('tooLarge',true,'termId',selected);
  end if;

  if bind then
    expiry := observed+interval '168 hours';
    insert into desk_private.dot_snapshots(user_id,observed_at,expires_at,term_id,target_week,manifest)
    values(uid,observed,expiry,selected,target,jsonb_build_object('protocol',2,
      'termId',selected,'targetWeek',target,'currentWeek',current_week,'windowStart',earliest,
      'timezone',status->>'timezone','weekStart',status->>'start','weekEnd',status->>'end',
      'historyUpper',status->'upper','rows',version_index,
      'taskScope','allTasksInTerm',
      'taskTombstones',(select coalesce(jsonb_object_agg(e.id,e.version),'{}')
        from public.desk_entities e where e.user_id=uid and e.kind='prepTasks' and e.deleted),
      'taskGroups',(select coalesce(jsonb_agg(to_jsonb(groups) order by groups.course_id,groups.week),'[]') from (
        select e.payload->>'courseId' as course_id,e.payload->>'week' as week,
          jsonb_agg(e.id order by (e.payload->>'position')::numeric,e.id) as task_ids
        from public.desk_entities e where e.user_id=uid and e.kind='prepTasks' and not e.deleted
          and e.payload->>'termId'=selected and coalesce(e.payload->>'disposition','active')='active'
        group by 1,2) groups),
      'budgetVersions',(select jsonb_object_agg(week_day::date::text,
        (select e.version from public.desk_entities e where e.user_id=uid and e.kind='plans' and e.id=week_day::date::text and not e.deleted))
        from (select generate_series(earliest::timestamp,(current_week+7)::timestamp,interval '7 days') as week_day union select target::timestamp) weeks)))
    returning id into baseline;
  end if;
  return response||jsonb_build_object('snapshotId',baseline,'expiresAt',expiry);
end;
$$;

create function desk_private.desk_dot_binding(snapshot_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  uid uuid := auth.uid();
  found_snapshot desk_private.dot_snapshots%rowtype;
begin
  if uid is null then raise exception 'Authentication required' using errcode='42501'; end if;
  perform set_config('response.headers','[{"Cache-Control":"no-store"}]',true);
  perform pg_advisory_xact_lock(hashtextextended(uid::text,0));
  delete from desk_private.dot_snapshots d where d.user_id=uid and d.expires_at<=greatest(clock_timestamp(),
    (select c.last_accepted_at from desk_private.prep_coverage c where c.user_id=uid));
  select * into found_snapshot from desk_private.dot_snapshots d where d.user_id=uid and d.id=snapshot_id;
  if not found then return null; end if;
  return jsonb_build_object('snapshotId',found_snapshot.id,'termId',found_snapshot.term_id,
    'targetWeek',found_snapshot.target_week,'observedAt',found_snapshot.observed_at,'expiresAt',found_snapshot.expires_at);
end;
$$;

create function desk_private.desk_dot_history(term_id text,upper_seq bigint,after_seq bigint,after_item integer) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  uid uuid := auth.uid();
  max_seq bigint;
  result jsonb;
begin
  if uid is null then raise exception 'Authentication required' using errcode='42501'; end if;
  perform set_config('response.headers','[{"Cache-Control":"no-store"}]',true);
  select c.last_seq into max_seq from desk_private.prep_coverage c where c.user_id=uid;
  if max_seq is null or term_id is null or upper_seq is null or after_seq is null or after_item is null
    or upper_seq<0 or upper_seq>max_seq or after_seq<0 or after_seq>upper_seq or after_item<0
    or not exists(select 1 from public.desk_entities e where e.user_id=uid and e.kind='terms' and e.id=term_id and not e.deleted)
    then raise exception 'Invalid Dot history cursor' using errcode='22023'; end if;
  with candidates as (
    select e.* from desk_private.prep_events e where e.user_id=uid
      and (e.term_id=desk_dot_history.term_id or e.action='timezone')
      and e.seq<=upper_seq and (e.seq,e.item_index)>(after_seq,after_item)
    order by e.seq,e.item_index limit 101
  ), page as (
    select *,row_number() over(order by seq,item_index) as row_num from candidates
  )
  select jsonb_build_object('upper',upper_seq,'hasMore',count(*)>100,
    'cursor',(select jsonb_build_object('seq',p.seq,'itemIndex',p.item_index) from page p
      where p.row_num<=100 order by p.row_num desc limit 1),'events',coalesce(
    jsonb_agg(jsonb_build_object('seq',seq,'itemIndex',item_index,'taskId',task_id,
      'courseId',course_id,'action',action,'reason',desk_private.dot_redact(to_jsonb(reason)),'acceptedAt',accepted_at,
      'before',before_state,'after',after_state,'rolledOutFromWeek',rolled_out_from_week,
      'effectiveAt',effective_at,'timezone',next_timezone) order by seq,item_index)
    filter(where row_num<=100),'[]'::jsonb))
  into result from page;
  return result;
end;
$$;

create function public.desk_dot_read(term_id text,target_week date,bind boolean) returns jsonb
language sql security invoker set search_path='' as $$ select desk_private.desk_dot_read(term_id,target_week,bind) $$;
create function public.desk_dot_binding(snapshot_id uuid) returns jsonb
language sql security invoker set search_path='' as $$ select desk_private.desk_dot_binding(snapshot_id) $$;
create function public.desk_dot_history(term_id text,upper_seq bigint,after_seq bigint,after_item integer) returns jsonb
language sql security invoker set search_path='' as $$ select desk_private.desk_dot_history(term_id,upper_seq,after_seq,after_item) $$;
revoke all on function desk_private.desk_dot_read(text,date,boolean),desk_private.desk_dot_binding(uuid),
  desk_private.desk_dot_history(text,bigint,bigint,integer),public.desk_dot_read(text,date,boolean),
  public.desk_dot_binding(uuid),public.desk_dot_history(text,bigint,bigint,integer) from public,anon;
grant execute on function desk_private.desk_dot_read(text,date,boolean),desk_private.desk_dot_binding(uuid),
  desk_private.desk_dot_history(text,bigint,bigint,integer),public.desk_dot_read(text,date,boolean),
  public.desk_dot_binding(uuid),public.desk_dot_history(text,bigint,bigint,integer) to authenticated;
commit;
