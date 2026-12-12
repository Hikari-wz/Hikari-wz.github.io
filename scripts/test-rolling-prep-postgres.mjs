import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { installDeskSchema, userA, userB } from './fixtures/desk-db.mjs';
import { academic } from './fixtures/academic.mjs';
import { diff, materialize } from '../src/features/desk/entities.ts';
import { rollingAcademicFixture } from './fixtures/rolling-academic.mjs';
import { propose, recordDecision } from '../src/features/academic/review.ts';
import { prepHistoryCache } from '../src/features/prep/history-cache.ts';

const endpoint = new URL(process.env.ROLLING_PREP_TEST_DATABASE_URL ?? '');
if (!['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) ||
    endpoint.pathname !== '/rolling_prep_test') {
  throw new Error('Use the disposable local rolling_prep_test PostgreSQL server.');
}
const name = 'rolling_prep_test_' + randomUUID().replaceAll('-', '');
const admin = new pg.Client({ connectionString: endpoint.href });
await admin.connect();
const version = (await admin.query('show server_version')).rows[0].server_version;
const clients = [];
let created = false;
try {
  await admin.query('create database ' + name);
  created = true;
  endpoint.pathname = '/' + name;
  for (const label of ['observer', 'writer-a', 'writer-b']) {
    const connection = new pg.Client({ connectionString: endpoint.href, application_name: label });
    await connection.connect();
    clients.push(connection);
  }
  const [observer, a, b] = clients;
  await installDeskSchema(sql => observer.query(sql));
  await observer.query(await readFile('supabase/tests/rls_rollback.sql', 'utf8'));
  console.log('SQL rollback suite passed on real PostgreSQL.');
  // Inspect effective grants after all migrations, including inherited PUBLIC privileges.
  const tables = (await observer.query(`
    select n.nspname || '.' || c.relname as name, c.relrowsecurity as rls,
      has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') as anonymous,
      has_table_privilege('authenticated', c.oid, 'SELECT') as readable,
      has_table_privilege('authenticated', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE') as writable
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r','p') and (n.nspname = 'desk_private'
      or (n.nspname = 'public' and left(c.relname,5) = 'desk_'))`)).rows;
  for (const name of ['public.desk_entities','public.desk_operations','desk_private.prep_receipts',
    'desk_private.prep_coverage','desk_private.prep_events','desk_private.dot_snapshots','desk_private.prep_proposals']) {
    assert.ok(tables.some(table => table.name === name), name);
  }
  for (const table of tables) {
    assert.equal(table.rls, true, table.name);
    assert.equal(table.anonymous, false, table.name);
    assert.equal(table.writable, false, table.name);
    assert.equal(table.readable, table.name === 'public.desk_entities', table.name);
  }
  const functions = (await observer.query(`
    select p.oid::regprocedure::text as name, n.nspname, p.proname, p.prosecdef, p.proconfig,
      has_function_privilege('anon',p.oid,'EXECUTE') as anonymous,
      has_function_privilege('authenticated',p.oid,'EXECUTE') as authenticated
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'desk_private' or (n.nspname = 'public' and left(p.proname,5) = 'desk_')`)).rows;
  const definers = functions.filter(fn => fn.prosecdef);
  assert.ok(definers.some(fn => fn.proname === 'desk_dot_command'));
  for (const fn of definers) {
    assert.equal(fn.nspname, 'desk_private', fn.name);
    assert.ok(fn.proconfig?.includes('search_path=""'), fn.name);
  }
  for (const fn of functions) assert.equal(fn.anonymous, false, fn.name);
  for (const name of ['require_reviewable_dot_text','set_dot_proposal_writes','enable_rolling_prep']) {
    const restricted = functions.filter(fn => fn.proname === name);
    assert.ok(restricted.length, name);
    for (const fn of restricted) assert.equal(fn.authenticated, false, fn.name);
  }
  console.log('Desk grants and RLS verified on %d tables, %d functions and %d definers.',
    tables.length, functions.length, definers.length);
  const boundary = (await observer.query(`
    select desk_private.prep_day_start(date '2027-01-04','Asia/Shanghai') as new_year,
      extract(epoch from desk_private.prep_day_start(date '2027-03-15','America/New_York')
        - desk_private.prep_day_start(date '2027-03-08','America/New_York'))/3600 as dst_hours
  `)).rows[0];
  assert.equal(boundary.new_year.toISOString(), '2027-01-03T16:00:00.000Z');
  assert.equal(Number(boundary.dst_hours), 167);
  const { data } = academic();
  data.prepTasks = ['task-a', 'task-b', 'task-c'].map((id, position) => ({
    id, position, courseId: 'school-0', termId: 'term-test', week: '2026-12-28',
    done: false, title: id, notes: '',
  }));
  async function begin(client, user = userA) {
    await client.query('begin');
    await client.query('set local role authenticated');
    await client.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
  }
  async function v2(client, id, changes, actions) {
    return (await client.query('select public.desk_commit_v2($1,$2,$3) as receipt', [
      id, JSON.stringify(changes), JSON.stringify({ type: 'manual', actions }),
    ])).rows[0].receipt;
  }
  await begin(a);
  await a.query('select public.desk_commit($1,$2)', [randomUUID(), JSON.stringify(diff([], data))]);
  await a.query('commit');
  await observer.query('select desk_private.enable_rolling_prep($1)', [userA]);
  await observer.query('select desk_private.set_dot_proposal_writes($1,true)', [userA]);
  const [pidA, pidB] = await Promise.all([a, b].map(async client =>
    (await client.query('select pg_backend_pid() as pid')).rows[0].pid));
  assert.notEqual(pidA, pidB);
  console.log('PostgreSQL %s physical backends A=%d B=%d', version, pidA, pidB);

  const change = (id, expected, payload) => ({
    id, kind: 'prepTasks', expected, ordinal: data.prepTasks.find(task => task.id === id).position,
    payload, deleted: false,
  });
  async function waitForB() {
    for (let retries = 0; retries < 200; retries++) {
      const status = (await observer.query(
        'select wait_event_type,wait_event,pg_blocking_pids(pid) as blockers from pg_stat_activity where pid=$1',
        [pidB])).rows[0];
      if (status?.wait_event_type === 'Lock' && status.wait_event === 'advisory' && status.blockers.includes(pidA)) return;
      await delay(20);
    }
    throw new Error('Writer B did not wait for the account advisory lock on writer A.');
  }
  async function compete(id, row, action, replay) {
    await begin(a);
    await begin(b);
    const first = await v2(a, id, [row], [action]);
    const second = v2(b, replay ? id : randomUUID(), [row], [action]).then(
      value => ({ value }), error => ({ error }),
    );
    await waitForB();
    await a.query('commit');
    const result = await second;
    if (replay) {
      assert.deepEqual(result.value, first);
      await b.query('commit');
    } else {
      assert.equal(result.error?.code, '40001');
      await b.query('rollback');
    }
    console.log(replay ? 'Same UUID waited and returned the original receipt.' : 'Concurrent writer waited and received 40001 after A committed.');
  }
  const [left, right, third] = data.prepTasks;
  await compete(randomUUID(), change(left.id, 1, { ...left, done: true }),
    { id: left.id, expected: 1, action: 'complete' }, false);
  await compete(randomUUID(), change(right.id, 1, { ...right, title: 'Edited once' }),
    { id: right.id, expected: 1, action: 'edit' }, true);
  const counts = async () => (await observer.query(`
    select (select count(*) from desk_private.prep_events where user_id=$1) as events,
      (select count(*) from desk_private.prep_receipts where user_id=$1) as receipts,
      (select count(*) from public.desk_operations where user_id=$1) as operations,
      (select jsonb_agg(jsonb_build_array(id,version,payload) order by id)
        from public.desk_entities where user_id=$1 and kind='prepTasks') as rows
  `, [userA])).rows[0];
  const before = await counts();
  assert.deepEqual([before.events, before.receipts, before.operations], ['5', '2', '3']);
  await begin(a);
  await assert.rejects(v2(a, randomUUID(), [
    change(third.id, 1, { ...third, notes: 'must roll back' }),
    change(right.id, 2, { ...right, title: 'Edited once', originalWeek: right.week, originBasis: 'observed',
      disposition: 'merged', reason: 'invalid target', mergedInto: left.id }),
  ], [
    { id: third.id, expected: 1, action: 'edit' },
    { id: right.id, expected: 2, action: 'merge', targetExpected: 2, reason: 'invalid target' },
  ]), { code: '22023' });
  await a.query('rollback');
  assert.deepEqual(await counts(), before);
  console.log('Final graph failure rolled back both tasks, versions, events and receipts.');

  await begin(a);
  await begin(b);
  const changed = change(third.id, 1, { ...third, title: 'Version for the atomic Dot observation' });
  await v2(a, randomUUID(), [changed], [{ id: third.id, expected: 1, action: 'edit' }]);
  const dotWaiting = b.query('select public.desk_dot_read(null,null,true) as observation');
  await waitForB();
  await a.query('commit');
  const consistent = (await dotWaiting).rows[0].observation;
  assert.equal(consistent.rows.find(row => row.id === third.id).payload.title, changed.payload.title);
  const observedVersion = consistent.versions.find(row => row.id === third.id).version;
  assert.equal(observedVersion,2);
  await b.query('commit');
  const { manifest } = (await observer.query('select manifest from desk_private.dot_snapshots where id=$1',
    [consistent.snapshotId])).rows[0];
  assert.equal(manifest.rows.find(row => row.id === third.id).version, observedVersion);
  console.log('Dot read waited on a concurrent Prep write and bound the version shown in its business snapshot.');

  await begin(a);
  await a.query(`select public.desk_dot_read(null,null,true)->>'snapshotId' from generate_series(1,48)`);
  await a.query('commit');
  await begin(a);
  await begin(b);
  const { id: lastBinding } = (await a.query(
    "select public.desk_dot_read(null,null,true)->>'snapshotId' as id")).rows[0];
  assert.ok(lastBinding);
  const extraBinding = assert.rejects(b.query('select public.desk_dot_read(null,null,true)'),
    { code: 'P0001', detail: 'DOT_SNAPSHOT_LIMIT' });
  await waitForB();
  await a.query('commit');
  await extraBinding;
  await b.query('rollback');
  const { count, original, last } = (await observer.query(`
    select count(*)::int as count, bool_or(id=$2) as original, bool_or(id=$3) as last
    from desk_private.dot_snapshots where user_id=$1
  `, [userA, consistent.snapshotId, lastBinding])).rows[0];
  assert.deepEqual({ count, original, last }, { count: 50, original: true, last: true });
  console.log('Dot binding race at 49/50: one physical connection created the last binding and the other was refused.');

  const command = async (connection, id, payload) => (await connection.query(
    'select public.desk_dot_command($1,$2) as result', [id, JSON.stringify(payload)])).rows[0].result;
  async function save(connection, observation, operations) {
    const proposalId = randomUUID();
    await command(connection, randomUUID(), { type: 'save', proposalJson: JSON.stringify({
      schemaVersion: 1, proposalId, termId: observation.termId, targetWeek: observation.targetWeek,
      snapshotId: observation.snapshotId, summary: 'Synthetic proposal', operations,
    }) });
    return { type: 'apply', proposalId, expectedVersion: 1 };
  }
  const edit = (taskId, title) => ({ action: 'edit', taskId, fields: { title }, reason: 'Synthetic edit' });
  await begin(a);
  const batch = await save(a, consistent, [edit(right.id, 'Batch B'), edit(third.id, 'Batch C')]);
  const rival = await save(a, consistent, [edit(right.id, 'Competing edit')]);
  await a.query('commit');
  const pendingState = await counts();
  // Fail the second event after the entity changes and first event have run.
  await observer.query(`create function public.test_last_event() returns trigger language plpgsql as $$
    begin if new.item_index=1 then raise exception 'synthetic final event failure'; end if; return new; end $$;
    create trigger test_last_event before insert on desk_private.prep_events
    for each row execute function public.test_last_event()`);
  const batchId = randomUUID();
  await begin(a);
  await assert.rejects(command(a, batchId, batch), /synthetic final event failure/);
  await a.query('rollback');
  assert.deepEqual(await counts(), pendingState);
  assert.equal((await observer.query('select status from desk_private.prep_proposals where proposal_id=$1',
    [batch.proposalId])).rows[0].status, 'pending');
  await observer.query('drop trigger test_last_event on desk_private.prep_events');
  await begin(a);
  await begin(b);
  const receipt = await command(a, batchId, batch);
  const loser = assert.rejects(command(b, randomUUID(), rival), { code: '40001' });
  await waitForB();
  await a.query('commit');
  await loser;
  await b.query('rollback');
  const appliedState = await counts();
  assert.equal(+appliedState.events, +pendingState.events + 2);
  assert.equal(+appliedState.receipts, +pendingState.receipts + 1);
  assert.deepEqual(appliedState.rows.map(([id,version]) => [id, version]),
    pendingState.rows.map(([id,version]) => [id, version + Number(id !== left.id)]));
  await begin(a);
  await begin(b);
  const undoId = randomUUID();
  const undo = { type: 'undo', proposalId: batch.proposalId, expectedVersion: receipt.version, reason: 'Restore' };
  const undone = await command(a, undoId, undo);
  const same = command(b, undoId, undo);
  await waitForB();
  await a.query('commit');
  assert.deepEqual(await same, undone);
  await b.query('commit');
  const restored = await counts();
  assert.equal(+restored.events, +appliedState.events + 2);
  assert.equal(+restored.receipts, +appliedState.receipts + 1);
  console.log('Dot final-event rollback, competing approvals and identical undo UUID replay passed.');

  // Bind again after compensation, then race an ordinary completion against approval.
  await observer.query("update desk_private.dot_snapshots set expires_at=clock_timestamp()-interval '1 second' where id=$1",[lastBinding]);
  await begin(a);
  const fresh = (await a.query('select public.desk_dot_read(null,null,true) as s')).rows[0].s;
  const pendingEdit = await save(a, fresh, [edit(third.id,'Must not overwrite completion')]);
  await a.query('commit');
  const live = fresh.rows.find(row => row.kind === 'prepTasks' && row.id === third.id);
  await begin(a);
  await begin(b);
  await v2(a,randomUUID(),[change(third.id,live.version,{...live.payload,done:true})],
    [{id:third.id,expected:live.version,action:'complete'}]);
  const refused = assert.rejects(command(b,randomUUID(),pendingEdit),{code:'40001'});
  await waitForB();
  await a.query('commit');
  await refused;
  await b.query('rollback');
  const completed = await counts();
  assert.equal(completed.rows.find(([id]) => id === third.id)[2].done,true);
  assert.equal(+completed.events,+restored.events+1);
  assert.equal(+completed.receipts,+restored.receipts+2); // save and ordinary completion
  console.log('Ordinary completion won the account lock, pending approval preserved the completion.');
  const { redacted } = (await observer.query('select desk_private.dot_redact(to_jsonb($1::text)) as redacted',
    ["保留'HTTPS://example.test/signed?token=synthetic'与普通 don't 文本"])).rows[0];
  assert.equal(redacted, "保留'[链接或凭据已省略]'与普通 don't 文本");

  const academicUser = randomUUID();
  const academicTimer = rollingAcademicFixture();
  await observer.query('insert into auth.users values($1)', [academicUser]);
  await begin(a, academicUser);
  await a.query('select public.desk_commit($1,$2)', [randomUUID(), JSON.stringify(diff([], academicTimer.data))]);
  await a.query('commit');
  await observer.query('select desk_private.enable_rolling_prep($1)', [academicUser]);
  await observer.query('update desk_private.prep_coverage set last_accepted_at=$2 where user_id=$1',
    [academicUser, new Date(academicTimer.acceptedAt).toISOString()]);
  const desktopSnapshot = async connection => (await connection.query('select public.desk_snapshot() as rows')).rows[0].rows;
  await begin(a, academicUser);
  const beforeTimer = await desktopSnapshot(a);
  const afterTimer = materialize(beforeTimer);
  afterTimer.timer = null;
  afterTimer.sessions.push(academicTimer.session);
  const timerId = randomUUID();
  const payload = [timerId, JSON.stringify(diff(beforeTimer, afterTimer)), '{"type":"timerFinish","selections":[]}'];
  const firstReceipt = (await a.query('select public.desk_commit_v2($1,$2,$3) as receipt', payload)).rows[0].receipt;
  await begin(b, academicUser);
  const retry = b.query('select public.desk_commit_v2($1,$2,$3) as receipt', payload);
  await waitForB();
  await a.query('commit');
  assert.deepEqual((await retry).rows[0].receipt, firstReceipt);
  const fromSecondDevice = await desktopSnapshot(b);
  const reconciled = materialize(fromSecondDevice);
  assert.equal(reconciled.academic.adjustments[0].state, 'invalid');
  assert.equal(reconciled.sessions.filter(row => row.id === academicTimer.session.id).length, 1);
  const proposal = propose(reconciled, academicTimer.term, academicTimer.acceptedAt + 60_000, true);
  recordDecision(reconciled, proposal, academicTimer.acceptedAt + 60_000);
  await b.query('select public.desk_commit($1,$2)', [randomUUID(), JSON.stringify(diff(fromSecondDevice, reconciled))]);
  assert.deepEqual(materialize(await desktopSnapshot(b)).academic.adjustments.map(item => item.state), ['invalid','pending']);
  await b.query('commit');
  console.log('T12: second physical connection saw persisted invalidation, reconfirmed, and replayed the original timer receipt without a duplicate session.');

  const scale = academic().data;
  scale.prepTasks = Array.from({ length: 500 }, (_, position) => ({
    ...left, id: 'size-task-' + position, position, notes: 'x'.repeat(10_000),
  }));
  await a.query('begin');
  await a.query('set local role authenticated');
  await a.query("select set_config('request.jwt.claim.sub',$1,true)", [userB]);
  await a.query('select public.desk_commit($1,$2)', [randomUUID(), JSON.stringify(diff([], scale))]);
  await a.query('commit');
  await observer.query('select desk_private.enable_rolling_prep($1)', [userB]);
  await observer.query('select desk_private.set_dot_proposal_writes($1,true)', [userB]);
  async function scaleBytes() {
    await a.query('begin');
    await a.query('set local role authenticated');
    await a.query("select set_config('request.jwt.claim.sub',$1,true)", [userB]);
    const rows = (await a.query('select public.desk_snapshot() as rows')).rows[0].rows;
    await a.query('commit');
    return Buffer.from(JSON.stringify(rows));
  }
  const snapshot = await scaleBytes();
  await observer.query(`
    insert into desk_private.prep_events
      (user_id,seq,item_index,operation_id,task_id,term_id,course_id,action,accepted_at,planning_timezone,after_state)
    select e.user_id,series.seq,0,gen_random_uuid(),e.task_id,e.term_id,e.course_id,'edit',e.accepted_at,e.planning_timezone,e.after_state
    from generate_series(2,5001) series(seq)
    join desk_private.prep_events e on e.user_id=$1 and e.seq=1 and e.item_index=(series.seq-2)%500
  `, [userB]);
  await observer.query('update desk_private.prep_coverage set last_seq=5001 where user_id=$1', [userB]);
  assert.deepEqual(await scaleBytes(), snapshot);
  console.log('500 tasks with maximum notes, 5,000 added events: unchanged snapshot JSON (%d bytes).', snapshot.length);
  const history = prepHistoryCache();
  let pages = 0;
  const load = upper => history.read('scale-term/course', upper, async cursor => {
    pages++;
    return (await a.query('select public.desk_prep_history($1,$2,$3,$4,$5) as page',
      ['term-test', 'school-0', upper, cursor.seq, cursor.itemIndex])).rows[0].page;
  });
  await begin(a, userB);
  const coldStart = performance.now();
  const events = await load(5000);
  const coldMs = performance.now() - coldStart;
  assert.equal(events.length, 5499);
  assert.equal(pages, 55);
  const warmStart = performance.now();
  assert.deepEqual(await load(5000), events);
  const warmMs = performance.now() - warmStart;
  assert.equal(pages, 55);
  assert.equal((await load(5001)).length, 5500);
  assert.equal(pages, 56);
  await a.query('commit');
  console.log('History 5,499 events cold: 55 calls / %s ms. Warm: 0 calls / %s ms. Increment: 1 call.',
    coldMs.toFixed(1), warmMs.toFixed(1));
  await begin(a, userB);
  const startDot = performance.now();
  const { dot } = (await a.query('select public.desk_dot_read(null,null,true) as dot')).rows[0];
  const dotMs = performance.now() - startDot;
  assert.ok(dot.snapshotId && dot.historyStats.length === 4);
  assert.equal(dot.rows.filter(row => row.kind === 'prepTasks').length, 500);
  assert.ok(dot.historySummary.length < 30);
  assert.equal(dot.upper, 5001);
  await a.query('commit');
  // Populate the capacity fixture from a validated pending proposal with its full detail.
  await begin(b, userB);
  const seed = await save(b, dot, [edit('size-task-0', 'Scale fixture edit')]);
  await b.query('commit');
  await observer.query(`insert into desk_private.prep_proposals
    select (jsonb_populate_record(null::desk_private.prep_proposals,
      to_jsonb(p) || jsonb_build_object('proposal_id',ids.id,'proposal_seq',seq,
        'request',jsonb_set(p.request,'{proposalId}',to_jsonb(ids.id)),
        'save_operation_id',gen_random_uuid()))).*
    from desk_private.prep_proposals p cross join
      (select seq,gen_random_uuid() as id from generate_series(2,200) seq) ids
    where p.user_id=$1 and p.proposal_id=$2`, [userB,seed.proposalId]);
  await begin(b,userB);
  let beforeSeq = null;
  const seen = new Set();
  do {
    const page = (await b.query('select public.desk_dot_proposals($1,50) as page',[beforeSeq])).rows[0].page;
    assert.equal(page.proposals.length,50);
    for (const item of page.proposals) {
      assert.equal(item.effects,undefined);
      seen.add(item.proposalId);
    }
    beforeSeq = page.hasMore ? page.nextBeforeSeq : null;
  } while (beforeSeq !== null);
  assert.equal(seen.size,200);
  await b.query('commit');
  assert.deepEqual(await scaleBytes(),snapshot);
  console.log('200 full proposal records paginated once each, ordinary snapshot identical.');
  await begin(b, userA);
  assert.equal((await b.query('select public.desk_dot_binding($1) as binding',[dot.snapshotId])).rows[0].binding,null);
  await b.query('commit');
  await begin(b, userB);
  let cursor = { seq: 0, itemIndex: 0 };
  let historyCount = 0;
  for (;;) {
    const { page } = (await b.query('select public.desk_dot_history($1,$2,$3,$4) as page',
      [dot.termId, dot.upper, cursor.seq, cursor.itemIndex])).rows[0];
    assert.equal(page.upper,dot.upper);
    assert.ok(page.events.length<=100);
    historyCount+=page.events.length;
    cursor=page.events.at(-1);
    if (!page.hasMore) break;
  }
  assert.equal(historyCount,5500);
  await b.query('commit');
  assert.deepEqual(await scaleBytes(), snapshot);
  console.log('Dot default response: %d JSON bytes / %s ms with 500 tasks and 5,000 events. Full history: %d events in fixed pages.',
    Buffer.byteLength(JSON.stringify(dot)),dotMs.toFixed(1),historyCount);
  await observer.query(`
    insert into public.desk_entities(user_id,kind,id,payload,ordinal,version,deleted)
    select e.user_id,e.kind,'oversize-task-'||i,
      jsonb_set(e.payload,'{id}',to_jsonb('oversize-task-'||i)),e.ordinal,1,false
    from generate_series(1,6300) i
    join public.desk_entities e on e.user_id=$1 and e.kind='prepTasks' and e.id='size-task-0'
  `, [userB]);
  await begin(b, userB);
  const { overflow } = (await b.query('select public.desk_dot_read(null,null,true) as overflow')).rows[0];
  assert.equal(overflow.tooLarge,true);
  assert.equal(overflow.rows,undefined);
  assert.equal(overflow.snapshotId,undefined);
  const { page } = (await b.query('select public.desk_dot_history($1,$2,0,0) as page',
    [overflow.termId,overflow.upper])).rows[0];
  assert.equal(page.events.length,100);
  await b.query('commit');
  assert.equal((await observer.query('select count(*)::int as count from desk_private.dot_snapshots where user_id=$1',
    [userB])).rows[0].count,1);
  console.log('Dot snapshot over 64 MiB returned capacity status without a new binding. Fixed-bound history remained readable.');

  // Phase 3 review regressions on real PostgreSQL: PG-1, PG-2, PG-3, PG-4b.
  const reviewUser = randomUUID();
  await observer.query('insert into auth.users values($1)', [reviewUser]);
  const reviewFixture = academic();
  const pgDates = (await observer.query(`
    with w as (select date_trunc('week', (clock_timestamp() at time zone 'Asia/Shanghai') + interval '14 days')::date as cur)
    select to_char(cur, 'YYYY-MM-DD') as cur,
      to_char(cur + 7, 'YYYY-MM-DD') as nxt,
      to_char(cur - 35, 'YYYY-MM-DD') as term_from,
      to_char(cur + 63, 'YYYY-MM-DD') as term_through
    from w
  `)).rows[0];
  const pgCurrentWeek = pgDates.cur;
  const pgTargetWeek = pgDates.nxt;
  const pgSundayIso = new Date(Date.parse(pgCurrentWeek + 'T00:00:00Z') + 6 * 86_400_000 + 13 * 3_600_000).toISOString();
  const pgMondayIso = new Date(Date.parse(pgTargetWeek + 'T00:00:00Z')).toISOString();
  const legacyUpperUuid = 'DDDDDDDD-DDDD-4DDD-8DDD-DDDDDDDDDDDD';
  reviewFixture.term.from = pgDates.term_from;
  reviewFixture.term.through = pgDates.term_through;
  reviewFixture.data.settings.timezone = 'Asia/Shanghai';
  reviewFixture.data.prepTasks = [
    { id: 'c1-done', courseId: 'school-1', termId: reviewFixture.term.id, week: pgTargetWeek, title: '已完成历史项', notes: '', done: true, position: 1 },
    { id: 'c1-collide', courseId: 'school-1', termId: reviewFixture.term.id, week: pgTargetWeek, title: '同位未完成项', notes: '', done: false, position: 1 },
    { id: 'c1-other', courseId: 'school-1', termId: reviewFixture.term.id, week: pgTargetWeek, title: '兄弟无冲突项', notes: '', done: false, position: 2 },
    { id: 'merge-src', courseId: 'school-0', termId: reviewFixture.term.id, week: pgTargetWeek, title: '合并来源', notes: 'https://example.test/old', done: false, position: 0 },
    { id: legacyUpperUuid, courseId: 'school-0', termId: reviewFixture.term.id, week: pgTargetWeek, title: '既有大写UUID项', notes: '', done: false, position: 1 },
  ];
  await begin(a, reviewUser);
  await a.query('select public.desk_commit($1,$2)', [randomUUID(), JSON.stringify(diff([], reviewFixture.data))]);
  await a.query('commit');
  await observer.query('select desk_private.enable_rolling_prep($1)', [reviewUser]);
  await observer.query('select desk_private.set_dot_proposal_writes($1,true)', [reviewUser]);
  await observer.query('update desk_private.prep_coverage set last_accepted_at=$2 where user_id=$1', [reviewUser, pgSundayIso]);

  await begin(a, reviewUser);
  const pgSundayObs = (await a.query('select public.desk_dot_read($1,$2,true) as obs', [reviewFixture.term.id, pgTargetWeek])).rows[0].obs;
  const pg1SameRaw = JSON.stringify({
    schemaVersion: 1, proposalId: randomUUID(), termId: reviewFixture.term.id, targetWeek: pgTargetWeek,
    snapshotId: pgSundayObs.snapshotId, summary: 'PG-1同周预览',
    operations: [edit('c1-collide', 'PG-2碰撞项编辑')],
  });
  const pg1Same = (await a.query('select public.desk_dot_preview($1) as r', [pg1SameRaw])).rows[0].r;
  assert.equal(pg1Same.ok, true);
  assert.equal(pg1Same.snapshot.snapshotWeek, pgCurrentWeek);
  assert.equal(pg1Same.snapshot.crossWeek, false);
  await a.query('commit');

  await observer.query('update desk_private.prep_coverage set last_accepted_at=$2 where user_id=$1', [reviewUser, pgMondayIso]);
  await begin(a, reviewUser);
  // PG-1 cross-week + PG-2 colliding-task edit preview/save/detail/apply/undo
  const pg1Cross = (await a.query('select public.desk_dot_preview($1) as r', [pg1SameRaw])).rows[0].r;
  assert.equal(pg1Cross.ok, true);
  assert.equal(pg1Cross.snapshot.snapshotWeek, pgCurrentWeek);
  assert.equal(pg1Cross.snapshot.serverWeek, pgTargetWeek);
  assert.equal(pg1Cross.snapshot.crossWeek, true);
  const pg2Pid = JSON.parse(pg1SameRaw).proposalId;
  await command(a, randomUUID(), { type: 'save', proposalJson: pg1SameRaw, expectedEffects: pg1Cross.effects });
  const pg2Detail = (await a.query('select public.desk_dot_proposal($1) as r', [pg2Pid])).rows[0].r;
  assert.equal(pg2Detail.stale, false);
  const pg2Applied = await command(a, randomUUID(), { type: 'apply', proposalId: pg2Pid, expectedVersion: 1 });
  assert.equal(pg2Applied.status, 'applied');
  const pg2UndoPrev = (await a.query('select public.desk_dot_undo_preview($1) as r', [pg2Pid])).rows[0].r;
  assert.equal(pg2UndoPrev.canUndo, true);
  await command(a, randomUUID(), { type: 'undo', proposalId: pg2Pid, expectedVersion: 2, reason: 'PG-2撤销' });

  // PG-3 sibling edit in colliding group apply/undo + colliding reorder still rejected
  const pgMonObs = (await a.query('select public.desk_dot_read($1,$2,true) as obs', [reviewFixture.term.id, pgTargetWeek])).rows[0].obs;
  await a.query('commit');
  await begin(a, reviewUser);
  await assert.rejects(a.query('select public.desk_dot_preview($1)', [JSON.stringify({
    schemaVersion: 1, proposalId: randomUUID(), termId: reviewFixture.term.id, targetWeek: pgTargetWeek,
    snapshotId: pgMonObs.snapshotId, summary: '碰撞组重排应拒绝',
    operations: [{ action: 'reorder', courseId: 'school-1', week: pgTargetWeek, taskIds: ['c1-other', 'c1-collide'], reason: '碰撞重排' }],
  })]), { code: '22023' });
  await a.query('rollback');
  await begin(a, reviewUser);
  const pg3Apply = await save(a, pgMonObs, [edit('c1-other', 'PG-3兄弟项编辑')]);
  const pg3Applied = await command(a, randomUUID(), pg3Apply);
  assert.equal(pg3Applied.status, 'applied');
  const pg3UndoPrev = (await a.query('select public.desk_dot_undo_preview($1) as r', [pg3Apply.proposalId])).rows[0].r;
  assert.equal(pg3UndoPrev.canUndo, true);
  await command(a, randomUUID(), { type: 'undo', proposalId: pg3Apply.proposalId, expectedVersion: 2, reason: 'PG-3撤销' });

  // PG-4b uppercase UUID create + merge.targetTaskId + legacy uppercase UUID edit & undo
  const pgFreshObs = (await a.query('select public.desk_dot_read($1,$2,true) as obs', [reviewFixture.term.id, pgTargetWeek])).rows[0].obs;
  for (const operation of [edit(legacyUpperUuid, 'https://example.test/new'),
    {action:'archive',taskId:'merge-src',reason:'https://example.test/archive'},
    {action:'merge',taskId:'merge-src',targetTaskId:legacyUpperUuid,reason:'[链接或凭据已省略]'},
    {action:'edit',taskId:'merge-src',fields:{notes:'清空原链接'},reason:'旧值隐藏'}]) {
    await a.query('savepoint review_guard');
    await assert.rejects(save(a,pgFreshObs,[operation]),{code:'22023',detail:'DOT_PRIVATE_REVIEW_REQUIRED'});
    await a.query('rollback to savepoint review_guard');
  }
  const pgUpperNew = randomUUID().toUpperCase();
  const pg4Apply = await save(a, pgFreshObs, [
    { action: 'create', taskId: pgUpperNew, courseId: 'school-0', week: pgTargetWeek, title: 'PG-4b新建', estimateMinutes: 30, reason: '新建' },
    { action: 'merge', taskId: 'merge-src', targetTaskId: pgUpperNew, reason: '合并到大写UUID' },
    edit(legacyUpperUuid, 'PG-4b既有大写UUID编辑'),
  ]);
  const pg4Applied = await command(a, randomUUID(), pg4Apply);
  assert.equal(pg4Applied.status, 'applied');
  const pg4UndoPrev = (await a.query('select public.desk_dot_undo_preview($1) as r', [pg4Apply.proposalId])).rows[0].r;
  assert.equal(pg4UndoPrev.canUndo, true);
  await command(a, randomUUID(), { type: 'undo', proposalId: pg4Apply.proposalId, expectedVersion: 2, reason: 'PG-4b撤销' });
  await a.query('commit');
  console.log('Phase 3 review regressions PG-1, PG-2, PG-3, PG-4b passed on real PostgreSQL.');
} finally {
  await Promise.allSettled(clients.map(client => client.end()));
  if (created) await admin.query('drop database ' + name);
  await admin.end();
}
