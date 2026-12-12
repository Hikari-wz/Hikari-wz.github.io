begin;

-- Check the server-built preview inside the command transaction. Include legacy
-- pending proposals on approval, but leave rejection, undo and receipt replay alone.
create function desk_private.require_reviewable_dot_text() returns trigger
language plpgsql security invoker set search_path = '' as $$
declare
  item jsonb;
  op jsonb;
  fields jsonb;
  k text;
  value jsonb;
begin
  if tg_op = 'UPDATE' and new.status <> 'applied' then return new; end if;
  for item in select jsonb_array_elements(new.preview->'items') loop
    op := new.request->'operations'->((item->>'index')::integer);
    if op->>'action' is distinct from item->>'action' then
      raise exception '提案预览与请求不一致' using errcode = '22023';
    end if;
    if op->>'action' not in ('edit','create') then continue; end if;
    fields := case when op->>'action' = 'edit' then op->'fields' else op end;
    foreach k in array array['title','notes'] loop
      if not (fields ? k) then continue; end if;
      foreach value in array array[fields->k, item->'before'->0->k, item->'after'->0->k] loop
        if value is not null and (desk_private.dot_redact(value) is distinct from value
            or strpos(value #>> '{}', '[链接或凭据已省略]') > 0) then
          raise exception '无法核对省略的标题或备注，请在备考中心手动修改后重新规划。'
            using errcode = '22023', detail = 'DOT_PRIVATE_REVIEW_REQUIRED';
        end if;
      end loop;
    end loop;
  end loop;
  return new;
end;
$$;
revoke all on function desk_private.require_reviewable_dot_text() from public, anon, authenticated;
create trigger require_reviewable_dot_text before insert or update of status
  on desk_private.prep_proposals for each row execute function desk_private.require_reviewable_dot_text();

commit;
