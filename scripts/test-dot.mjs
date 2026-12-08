import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { academic, plan, record, result } from './fixtures/academic.mjs';
import { deskDatabase, userA, userB } from './fixtures/desk-db.mjs';
import { diff, materialize } from '../src/features/desk/entities.ts';
import { calculateBudget } from '../src/features/study/planning.ts';
import { shiftDay } from '../src/features/study/time.ts';
import { dotSnapshot, dotJson, snapshotText } from '../src/features/dot/snapshot.ts';

test('Dot SQL and browser redact the same free-text spans and preserve surrounding prose', async () => {
  const fixture = await deskDatabase();
  try {
    const hidden = '[链接或凭据已省略]';
    const samples = [
      ['请查看https://example.test/signed?token=synthetic，继续复习。', `请查看${hidden}，继续复习。`],
      ["引用'https://example.test/signed?token=synthetic'后复习", `引用'${hidden}'后复习`],
      ['按“www.example.test/private”复习', `按“${hidden}”复习`],
      ['复习HTTPS://example.test/path\u3000保留正文', `复习${hidden}\u3000保留正文`],
      ['凭据Bearer\u00a0synthetic.token==，继续', `凭据${hidden}，继续`],
      ['示例eyJsynthetic.demo.signature；ghp_synthetic', `示例${hidden}；${hidden}`],
      ['凭据 sb_secret_synthetic_key 与 github_pat_synthetic123 和 sk-synthetic99', `凭据 ${hidden} 与 ${hidden} 和 ${hidden}`],
      ["保留普通文本、don't 和 task_sk-example", "保留普通文本、don't 和 task_sk-example"],
      // Heuristic boundary: plain-text passwords, emails, and unprefixed keys are NOT automatically redacted.
      ['启发式边界：密码 SyntheticPass123、邮箱 test@example.test、密钥 AKIAEXAMPLEKEY123456',
        '启发式边界：密码 SyntheticPass123、邮箱 test@example.test、密钥 AKIAEXAMPLEKEY123456'],
      ['x'.repeat(10_000), 'x'.repeat(10_000)],
    ];
    const input = samples.map(([plain]) => plain);
    const expected = samples.map(([, redacted]) => redacted);
    const { redacted } = (await fixture.db.query('select desk_private.dot_redact($1::jsonb) as redacted',
      [JSON.stringify(input)])).rows[0];
    assert.deepEqual(redacted, expected);
    assert.deepEqual(input.map(snapshotText), expected);
    assert.deepEqual(redacted.map(snapshotText), expected);
  } finally { await fixture.db.close(); }
});

test('Dot refuses the 51st active binding and replaces only expired capacity', async () => {
  const fixture = await deskDatabase();
  try {
    const { data } = academic();
    for (const user of [userA, userB]) {
      await fixture.commit(user, randomUUID(), diff([], data));
      await fixture.db.query('select desk_private.enable_rolling_prep($1)', [user]);
    }
    const read = async (user, bind) => (await fixture.as(user,
      'select public.desk_dot_read(null,null,$1) as result', [bind])).rows[0].result;
    const binding = async (user, id) => (await fixture.as(user,
      'select public.desk_dot_binding($1) as result', [id])).rows[0].result;
    const stored = async () => (await fixture.db.query(
      'select id,expires_at,manifest from desk_private.dot_snapshots where user_id=$1 order by id', [userA])).rows;
    const original = await read(userA, true);
    const { rows } = await fixture.as(userA, `
      select public.desk_dot_read(null,null,true)->>'snapshotId' as id from generate_series(1,49)
    `);
    const full = await stored();
    assert.equal(full.length, 50);
    await assert.rejects(read(userA, true), { code: 'P0001', detail: 'DOT_SNAPSHOT_LIMIT' });
    assert.deepEqual(await stored(), full);
    assert.equal((await read(userA, false)).snapshotId, null);
    assert.equal((await binding(userA, original.snapshotId)).snapshotId, original.snapshotId);
    assert.equal(await binding(userB, original.snapshotId), null);
    assert.ok((await read(userB, true)).snapshotId);

    const expired = rows[0].id;
    await fixture.db.query("update desk_private.dot_snapshots set expires_at=clock_timestamp()-interval '1 second' where id=$1",
      [expired]);
    const replacement = await read(userA, true);
    const after = await stored();
    assert.equal(after.length, 50);
    assert.notEqual(replacement.snapshotId, expired);
    assert.ok(after.some(item => item.id === replacement.snapshotId));
    assert.deepEqual(after.filter(item => item.id !== replacement.snapshotId), full.filter(item => item.id !== expired));
    assert.equal(await binding(userA, expired), null);
  } finally { await fixture.db.close(); }
});

test('Dot v2 uses one server observation, freezes a term-scoped manifest, and isolates accounts and pages', async () => {
  const fixture = await deskDatabase();
  try {
    const { data, term } = academic();
    const knownSunday = Date.parse('2027-01-03T21:30:00+08:00');
    const offset = Math.ceil((Date.now() - knownSunday + 86_400_000) / 604_800_000) * 7;
    const serverAt = knownSunday + offset * 86_400_000;
    const week = shiftDay('2026-12-28', offset);
    term.from = shiftDay(week, -49);
    term.through = shiftDay(week, 30);
    term.courses = term.courses.slice(0, 4);
    for (const [savedWeek, minutes] of [[week, 1000], [shiftDay(week,-7), 0]]) {
      const saved = plan(data, minutes);
      saved.week = savedWeek;
      saved.budget = calculateBudget(savedWeek, saved.minutes, saved.beforeExam, data.exams, data.settings);
      data.plans.push(saved);
    }
    data.sessions.push(record('dot-session', 'school-0', 27, week));
    data.timer = { id: 'dot-running', subjectId: 'school-0', day: week, startedAt: serverAt - 60_000,
      elapsedMs: 0, runningSince: serverAt - 60_000 };
    data.academic.results.push(result('dot-score', 'school-0', week, 0, { sessionId: 'dot-session' }),
      result('dot-hinted', 'school-1', week, 40, { condition: 'assisted' }));
    data.prepTasks = Array.from({ length: 32 }, (_, index) => ({
      id: 'dot-task-' + index, title: '合成任务 ' + index, termId: term.id,
      courseId: term.courses[index % 4].subjectId, week: shiftDay(week, (Math.floor(index / 4) - 6) * 7),
      notes: '查看 https://example.test/signed?token=synthetic-private', done: index === 24, position: index,
    }));
    const rollover = Array.from({ length: 4 }, (_, index) => ({
      ...data.prepTasks[24], id: 'rollover-' + index, done: index < 2, position: 32 + index,
    }));
    data.prepTasks.push(...rollover);
    data.prepMaterials = [{ id: randomUUID(), courseId: 'school-0', termId: term.id,
      name: '合成资料', kind: 'link', url: 'https://example.test/signed?token=synthetic-private' }];
    await fixture.commit(userA, randomUUID(), diff([], data));
    const read = async (user, bind = false, termId = null, target = null) => (await fixture.as(user,
      'select public.desk_dot_read($1,$2,$3) as result', [termId, target, bind])).rows[0].result;
    const binding = async (user, id) => (await fixture.as(user, 'select public.desk_dot_binding($1) as result', [id])).rows[0].result;
    assert.equal((await read(userA)).protocol, 1);
    await assert.rejects(read(null), { code: '42501' });
    await fixture.db.query('select desk_private.enable_rolling_prep($1)', [userA]);
    await fixture.db.query('update desk_private.prep_coverage set last_accepted_at=$2 where user_id=$1',
      [userA, new Date(serverAt).toISOString()]);
    const before = await fixture.snapshot(userA);
    const observation = await read(userA, true);
    assert.ok(observation.snapshotId);
    assert.equal(observation.week, week);
    assert.equal(observation.targetWeek, shiftDay(week, 7));
    const verified = { state: 'verified', observation, pendingCount: 0 };
    const slow = dotSnapshot(verified, null, null, serverAt - 600_000);
    const fast = dotSnapshot(verified, null, null, serverAt + 600_000);
    assert.deepEqual(fast, slow);
    const nearMidnight = serverAt + 145 * 60_000;
    const boundary = { ...verified, observation: { ...observation, serverNow: new Date(nearMidnight).toISOString() } };
    assert.equal(dotSnapshot(boundary, null, null, nearMidnight - 600_000).currentWeek, week);
    assert.equal(dotSnapshot(boundary, null, null, nearMidnight + 600_000).currentWeek, week);
    assert.equal(fast.academic.courses.length, 4);
    assert.equal(fast.study.weeks.length, 8);
    assert.equal(fast.prep.tasks.length, 36);
    assert.equal(fast.prep.sundayCandidateIds.length, 5);
    assert.equal(fast.prep.sundayCandidateIds.includes('dot-task-24'), false);
    assert.equal(fast.study.weeks.find(item => item.week === week).actual[0], 27);
    assert.equal(fast.study.weeks.find(item => item.week === shiftDay(week,-7)).available, 0);
    assert.equal(fast.study.weeks.find(item => item.week === shiftDay(week,-14)).available, null);
    const typicalJson = dotJson(fast);
    assert.match(typicalJson, /合成资料/);
    assert.doesNotMatch(JSON.stringify(observation) + typicalJson, /synthetic-private|\/signed\?/);
    console.log('Dot 4-course x 8-week typical snapshot: %d UTF-8 JSON bytes (%d tasks, %d weeks).',
      Buffer.byteLength(typicalJson, 'utf8'), fast.prep.tasks.length, fast.study.weeks.length);
    assert.equal(fast.academic.results.find(item => item.id === 'dot-score').value, 0);
    assert.equal(fast.academic.results.find(item => item.id === 'dot-hinted').independent, false);
    const draft = dotSnapshot({ state: 'offline', projection: materialize(before), pendingCount: 2 }, null, null, serverAt);
    assert.equal(draft.sync.confirmedAt, null);
    assert.equal(draft.revision.snapshotId, null);
    assert.equal(draft.prep.execution, null);

    const stored = (await fixture.db.query('select manifest from desk_private.dot_snapshots where id=$1', [observation.snapshotId])).rows[0].manifest;
    assert.equal(stored.taskGroups.flatMap(group => group.task_ids).length, 36);
    assert.equal(stored.budgetVersions[shiftDay(week, 7)], null);
    const rows = await fixture.snapshot(userA);
    const updated = materialize(rows);
    updated.prepTasks[0].title = '新的合成任务标题';
    const changes = diff(rows, updated);
    await fixture.as(userA, 'select public.desk_commit_v2($1,$2,$3)',
      [randomUUID(), JSON.stringify(changes), JSON.stringify({ type: 'manual', actions: [
        { id: changes[0].id, expected: changes[0].expected, action: 'edit' },
      ] })]);
    const scheduledRows = await fixture.snapshot(userA);
    const rescheduled = materialize(scheduledRows);
    const destination = shiftDay(week, 7);
    let position = rescheduled.prepTasks.find(task => task.id === 'dot-task-28').position;
    for (const task of rescheduled.prepTasks.filter(task => task.id === 'rollover-2' || task.id === 'rollover-3')) {
      task.week = destination;
      task.position = ++position;
    }
    const moves = diff(scheduledRows, rescheduled);
    await fixture.as(userA, 'select public.desk_commit_v2($1,$2,$3)',
      [randomUUID(), JSON.stringify(moves), JSON.stringify({ type: 'manual', actions: moves.map(row =>
        ({ id: row.id, expected: row.expected, action: 'reschedule', reason: '合成提前结转' })) })]);
    await fixture.db.query('update desk_private.prep_coverage set last_accepted_at=$2 where user_id=$1',
      [userA, new Date(serverAt + 12 * 3_600_000).toISOString()]);
    const nextWeek = await read(userA);
    assert.equal(nextWeek.week, shiftDay(week, 7));
    assert.deepEqual(nextWeek.historyStats.find(row => row.week === week).courses.find(row => row.courseId === 'school-0'),
      { courseId: 'school-0', total: 5, done: 3, moved: 2, archived: 0, merged: 0 });
    assert.equal((await read(userA)).snapshotId, null);
    assert.equal((await binding(userA,observation.snapshotId)).snapshotId, observation.snapshotId);
    assert.deepEqual((await fixture.db.query('select manifest from desk_private.dot_snapshots where id=$1', [observation.snapshotId])).rows[0].manifest, stored);
    assert.equal((await read(userB)).protocol, 1);
    assert.equal(await binding(userB, observation.snapshotId), null);
    await assert.rejects(fixture.as(userB, 'select public.desk_dot_history($1,1,0,0)', [term.id]), { code: '22023' });
    await assert.rejects(fixture.as(userA, 'select * from desk_private.dot_snapshots'), { code: '42501' });
    await assert.rejects(fixture.as(userA, "select desk_private.dot_redact('{}')"), { code: '42501' });
    await assert.rejects(read(userA, false, term.id, shiftDay(week,1)), { code: '22023' });
    await fixture.db.query("update desk_private.dot_snapshots set expires_at=clock_timestamp()-interval '1 second' where id=$1", [observation.snapshotId]);
    assert.equal(await binding(userA, observation.snapshotId), null);
    assert.equal((await fixture.db.query('select count(*)::int as count from desk_private.dot_snapshots')).rows[0].count, 0);
  } finally { await fixture.db.close(); }
});
