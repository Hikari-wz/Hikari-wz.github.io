begin;

-- This migration establishes storage only. Accounts remain on v1 until a
-- subsequent migration supplies the complete transaction and account switch.
create table desk_private.prep_coverage (
  user_id uuid primary key references auth.users(id) on delete cascade,
  protocol integer not null check (protocol = 2),
  started_at timestamptz not null,
  initial_timezone text not null,
  initial_week date not null check (extract(isodow from initial_week) = 1),
  baseline_seq bigint not null check (baseline_seq > 0),
  last_seq bigint not null check (last_seq >= baseline_seq),
  last_accepted_at timestamptz not null check (last_accepted_at >= started_at),
  writes_enabled boolean not null default true
);

create table desk_private.prep_events (
  user_id uuid not null references desk_private.prep_coverage(user_id) on delete cascade,
  seq bigint not null check (seq > 0),
  item_index integer not null check (item_index >= 0),
  operation_id uuid not null,
  task_id text,
  term_id text,
  course_id text,
  action text not null check (action in
    ('baseline','create','edit','reschedule','complete','reopen','merge','archive','reorder','import','restore','timerFinish','timezone')),
  reason text check (char_length(reason) between 1 and 500),
  proposal_id uuid,
  accepted_at timestamptz not null,
  planning_timezone text not null,
  before_version bigint,
  after_version bigint,
  before_state jsonb,
  after_state jsonb,
  changed_fields text[] not null default '{}',
  rolled_out_from_week date,
  initial_title_fingerprint text,
  effective_at timestamptz,
  previous_timezone text,
  next_timezone text,
  primary key (user_id, seq, item_index),
  unique (user_id, operation_id, task_id),
  check (
    (action = 'timezone' and task_id is null and term_id is null and course_id is null
       and effective_at is not null and previous_timezone is not null and next_timezone is not null
       and before_state is null and after_state is null)
    or
    (action <> 'timezone' and task_id is not null and term_id is not null and course_id is not null
       and effective_at is null and previous_timezone is null and next_timezone is null and after_state is not null)
  )
);
create index prep_events_scope on desk_private.prep_events(user_id,term_id,course_id,seq,item_index);
create index prep_events_task on desk_private.prep_events(user_id,task_id,seq,item_index);
create index prep_events_import_title on desk_private.prep_events
  (user_id,term_id,course_id,(after_state->>'originalWeek'),initial_title_fingerprint)
  where initial_title_fingerprint is not null;
create index prep_events_timezone on desk_private.prep_events(user_id,effective_at,seq,item_index)
  where action = 'timezone';

alter table desk_private.prep_coverage enable row level security;
alter table desk_private.prep_events enable row level security;
revoke all on desk_private.prep_coverage, desk_private.prep_events from public, anon, authenticated;

commit;
