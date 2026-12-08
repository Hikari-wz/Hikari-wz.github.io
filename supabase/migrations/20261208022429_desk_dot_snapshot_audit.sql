begin;

create function desk_private.dot_limit_bindings() returns trigger
language plpgsql set search_path='' as $$
begin
  -- The read RPC already holds this lock through expiry cleanup and insertion.
  -- Taking it here also protects other direct inserts into the private table.
  perform pg_advisory_xact_lock(hashtextextended(new.user_id::text,0));
  if exists (
    select 1 from desk_private.dot_snapshots d
    where d.user_id=new.user_id and d.expires_at>new.observed_at
    offset 49 limit 1
  ) then
    raise exception 'Active Dot planning snapshot limit reached'
      using errcode='P0001', detail='DOT_SNAPSHOT_LIMIT';
  end if;
  return new;
end;
$$;
revoke all on function desk_private.dot_limit_bindings() from public,anon,authenticated;

create trigger dot_limit_bindings before insert on desk_private.dot_snapshots
for each row execute function desk_private.dot_limit_bindings();

create or replace function desk_private.dot_redact(value jsonb) returns jsonb
language plpgsql immutable set search_path='' as $$
declare
  result jsonb;
  -- Match snapshotText in src/features/dot/snapshot.ts. Use ASCII token
  -- boundaries and explicitly match the JavaScript whitespace set.
  whitespace constant text := '\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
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
      result := to_jsonb(regexp_replace((value#>>'{}') collate "C", format(
        $pattern$(?:(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*://|(?<![a-z0-9_])www[.])[^%s<>"'’”，。；）]+|(?<![a-z0-9_])(?:Bearer[%s]+[a-z0-9._~+/-]+=*|eyJ[a-z0-9_-]+[.][a-z0-9_-]+[.][a-z0-9_-]+|(?:sb_(?:secret|publishable)_|sk-|gh[pousr]_|github_pat_)[a-z0-9_-]+)$pattern$,
        whitespace,whitespace),'[链接或凭据已省略]','gi'));
    else result := value;
  end case;
  return result;
end;
$$;
revoke all on function desk_private.dot_redact(jsonb) from public,anon,authenticated;

commit;
