begin;

create function desk_private.desk_prep_status() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  covered desk_private.prep_coverage%rowtype;
  wk record;
  read_at timestamptz;
  pending_zone text;
begin
  if uid is null then raise exception 'Authentication required' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended(uid::text,0));
  select * into covered from desk_private.prep_coverage where user_id=uid;
  if not found then return '{"protocol":1}'::jsonb; end if;
  read_at := greatest(clock_timestamp(),covered.last_accepted_at);
  select * into wk from desk_private.prep_week(uid,read_at);
  select e.next_timezone into pending_zone from desk_private.prep_events e
    where e.user_id=uid and e.action='timezone' and e.effective_at=wk.ends_at
    order by e.seq desc,e.item_index desc limit 1;
  return jsonb_build_object('protocol',2,'serverNow',read_at,'week',wk.week,'timezone',wk.timezone,
    'start',wk.starts_at,'end',wk.ends_at,'pendingTimezone',nullif(pending_zone,wk.timezone),
    'startedAt',covered.started_at,'initialWeek',covered.initial_week,'initialTimezone',covered.initial_timezone,
    'upper',covered.last_seq,'writesEnabled',covered.writes_enabled);
end;
$$;

create function desk_private.desk_prep_history(term_id text,course_id text,upper_seq bigint,after_seq bigint,after_item integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  coverage desk_private.prep_coverage%rowtype;
  result jsonb;
begin
  if uid is null then raise exception 'Authentication required' using errcode='42501'; end if;
  if term_id is null or course_id is null or after_seq is null or after_item is null
    or term_id !~ '^[A-Za-z0-9_-]{1,100}$' or course_id !~ '^[A-Za-z0-9_-]{1,100}$'
    or after_seq<0 or after_item<0 then
    raise exception 'Invalid Prep history cursor' using errcode='22023';
  end if;
  select * into coverage from desk_private.prep_coverage where user_id=uid;
  if not found then return jsonb_build_object('upper',0,'events','[]'::jsonb,'hasMore',false); end if;
  if upper_seq is null or upper_seq<0 or upper_seq>coverage.last_seq then
    raise exception 'Invalid Prep history bound' using errcode='22023';
  end if;
  with candidates as (
    (select e.* from desk_private.prep_events e where e.user_id=uid
      and e.term_id=desk_prep_history.term_id and e.course_id=desk_prep_history.course_id
      and e.seq<=upper_seq and (e.seq,e.item_index)>(after_seq,after_item)
      order by e.seq,e.item_index limit 101)
    union all
    (select e.* from desk_private.prep_events e where e.user_id=uid and e.action='timezone'
      and e.seq<=upper_seq and (e.seq,e.item_index)>(after_seq,after_item)
      order by e.seq,e.item_index limit 101)
  ), page as (
    select *,row_number() over(order by seq,item_index) as row_num
    from candidates order by seq,item_index limit 101
  )
  select jsonb_build_object('upper',upper_seq,'hasMore',count(*)>100,'events',
    coalesce(jsonb_agg(jsonb_build_object('seq',seq,'itemIndex',item_index,'action',action,'reason',reason,
      'acceptedAt',accepted_at,'before',before_state,'after',after_state,'rolledOutFromWeek',rolled_out_from_week,
      'initialTitleFingerprint',initial_title_fingerprint,'effectiveAt',effective_at,'nextTimezone',next_timezone)
      order by seq,item_index) filter (where row_num<=100),'[]'::jsonb))
  into result from page;
  return result;
end;
$$;

create function desk_private.desk_prep_fingerprints(titles jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  result jsonb;
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode='42501'; end if;
  if jsonb_typeof(titles) is distinct from 'array' or jsonb_array_length(titles)>100 or
    exists(select 1 from jsonb_array_elements(titles) t where jsonb_typeof(t)<>'string' or char_length(t#>>'{}')>200) then
    raise exception 'Invalid Prep import titles' using errcode='22023';
  end if;
  select coalesce(jsonb_agg(desk_private.prep_fingerprint(title) order by index),'[]') into result
    from jsonb_array_elements_text(titles) with ordinality t(title,index);
  return result;
end;
$$;

revoke all on function desk_private.desk_prep_status(), desk_private.desk_prep_history(text,text,bigint,bigint,integer),
  desk_private.desk_prep_fingerprints(jsonb) from public, anon;
grant execute on function desk_private.desk_prep_status(), desk_private.desk_prep_history(text,text,bigint,bigint,integer),
  desk_private.desk_prep_fingerprints(jsonb) to authenticated;

create function public.desk_prep_status() returns jsonb
language sql security invoker set search_path = '' as $$ select desk_private.desk_prep_status() $$;
create function public.desk_prep_history(term_id text,course_id text,upper_seq bigint,after_seq bigint,after_item integer)
returns jsonb language sql security invoker set search_path = '' as $$
  select desk_private.desk_prep_history(term_id,course_id,upper_seq,after_seq,after_item)
$$;
create function public.desk_prep_fingerprints(titles jsonb) returns jsonb
language sql security invoker set search_path = '' as $$
  select desk_private.desk_prep_fingerprints(titles)
$$;
revoke all on function public.desk_prep_status(), public.desk_prep_history(text,text,bigint,bigint,integer),
  public.desk_prep_fingerprints(jsonb) from public, anon;
grant execute on function public.desk_prep_status(), public.desk_prep_history(text,text,bigint,bigint,integer),
  public.desk_prep_fingerprints(jsonb) to authenticated;
commit;
