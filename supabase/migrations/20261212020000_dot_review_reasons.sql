begin;

-- Keep the original trigger and permissions. Compare the canonical request with
-- the server-built preview before saving and again for pre-migration approvals.
create or replace function desk_private.require_reviewable_dot_text() returns trigger
language plpgsql security invoker set search_path = '' as $$
declare
  item jsonb;
  op jsonb;
  fields jsonb;
  k text;
  idx integer := 0;
  value jsonb;
  invalid boolean;
begin
  if tg_op = 'UPDATE' and new.status <> 'applied' then return new; end if;
  -- Check types before extraction. SQL NULL must never count as a successful comparison.
  invalid := jsonb_typeof(new.request->'summary') is distinct from 'string'
    or jsonb_typeof(new.preview->'summary') is distinct from 'string'
    or jsonb_typeof(new.request->'operations') is distinct from 'array'
    or jsonb_typeof(new.preview->'items') is distinct from 'array'
    or new.request->>'summary' is distinct from new.summary
    or new.preview->>'summary' is distinct from new.summary
    or desk_private.dot_redact(to_jsonb(new.summary)) is distinct from to_jsonb(new.summary)
    or strpos(new.summary, '[链接或凭据已省略]') > 0;
  if invalid is false then
    invalid := new.operation_count is distinct from jsonb_array_length(new.request->'operations')
      or new.operation_count is distinct from jsonb_array_length(new.preview->'items');
  end if;
  if invalid is false then
    for item in select jsonb_array_elements(new.preview->'items') loop
      op := new.request->'operations'->idx;
      invalid := jsonb_typeof(op) is distinct from 'object'
        or jsonb_typeof(item) is distinct from 'object'
        or jsonb_typeof(op->'action') is distinct from 'string'
        or op->>'action' not in ('create','edit','archive','merge','reschedule','reorder')
        or jsonb_typeof(item->'before') is distinct from 'array'
        or jsonb_typeof(item->'after') is distinct from 'array'
        or item->'index' is distinct from to_jsonb(idx)
        or op->'action' is distinct from item->'action'
        or jsonb_typeof(op->'reason') is distinct from 'string'
        or op->'reason' is distinct from item->'reason'
        or desk_private.dot_redact(op->'reason') is distinct from op->'reason'
        or strpos(op->>'reason', '[链接或凭据已省略]') > 0;
      exit when invalid is not false;
      invalid := jsonb_array_length(item->'after') < 1
        or jsonb_array_length(item->'before') <> case op->>'action'
          when 'create' then 0 when 'reorder' then jsonb_array_length(item->'after') else 1 end
        or (op->>'action' <> 'reorder' and jsonb_array_length(item->'after') <> 1)
        or exists (select 1 from jsonb_array_elements((item->'before') || (item->'after')) t(task)
                   where jsonb_typeof(task) is distinct from 'object');
      exit when invalid is not false;
      idx := idx + 1;
      if op->>'action' in ('merge','archive') then
        invalid := item#>'{after,0,reason}' is distinct from op->'reason';
      elsif op->>'action' in ('edit','create') then
        fields := case when op->>'action' = 'edit' then op->'fields' else op end;
        invalid := jsonb_typeof(fields) is distinct from 'object' or fields = '{}'::jsonb;
        exit when invalid is not false;
        foreach k in array array['title','notes'] loop
          if op->>'action' = 'edit' and not (fields ? k) then continue; end if;
          -- The canonical create preview materializes omitted notes as an empty string.
          value := case when k = 'notes' and not (fields ? k) then '""'::jsonb else fields->k end;
          invalid := jsonb_typeof(value) is distinct from 'string'
            or value is distinct from item->'after'->0->k
            or desk_private.dot_redact(value) is distinct from value
            or strpos(value #>> '{}', '[链接或凭据已省略]') > 0;
          exit when invalid is not false;
          if op->>'action' = 'edit' then
            value := item->'before'->0->k;
            invalid := jsonb_typeof(value) is distinct from 'string'
              or desk_private.dot_redact(value) is distinct from value
              or strpos(value #>> '{}', '[链接或凭据已省略]') > 0;
            exit when invalid is not false;
          end if;
        end loop;
      end if;
      exit when invalid is not false;
    end loop;
  end if;
  if invalid is not false or idx = 0 or idx is distinct from new.operation_count then
    raise exception '摘要、理由、标题或备注无法核对，请移除私密内容后重新规划。'
      using errcode = '22023', detail = 'DOT_PRIVATE_REVIEW_REQUIRED';
  end if;
  return new;
end;
$$;
revoke all on function desk_private.require_reviewable_dot_text() from public, anon, authenticated;

commit;
