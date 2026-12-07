import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { installDeskSchema, userA, userB } from './fixtures/desk-db.mjs';
import { academic } from './fixtures/academic.mjs';
import { diff } from '../src/features/desk/entities.ts';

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
  async function begin(client) {
    await client.query('begin');
    await client.query('set local role authenticated');
    await client.query("select set_config('request.jwt.claim.sub',$1,true)", [userA]);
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
} finally {
  await Promise.allSettled(clients.map(client => client.end()));
  if (created) await admin.query('drop database ' + name);
  await admin.end();
}
