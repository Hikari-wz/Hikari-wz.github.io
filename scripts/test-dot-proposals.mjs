import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { academic, plan, record } from './fixtures/academic.mjs';
import { calculateBudget } from '../src/features/study/planning.ts';
import {
  DOT_PROPOSAL_MAX_BYTES,
  needsPrivateReview,
  parseStrictProposalJson,
  simulateDotProposal,
  validateProposalEnvelope,
} from '../src/features/dot/proposal.ts';

const baseEnvelope = (operations, overrides = {}) => ({
  schemaVersion: 1,
  proposalId: '550e8400-e29b-41d4-a716-446655440000',
  termId: 'term-test',
  targetWeek: '2027-01-04',
  summary: '合成周日滚动备考规划提案',
  snapshotId: '660e8400-e29b-41d4-a716-446655440000',
  operations,
  ...overrides,
});

test('strict JSON v1 enforces 256 KiB UTF-8 bound, duplicate-key rejection, and whitelist schema', () => {
  const validOp = {
    action: 'archive',
    taskId: 'task-1',
    reason: '与后续章节训练合并覆盖',
  };
  const ok = validateProposalEnvelope(JSON.stringify(baseEnvelope([validOp])));
  assert.equal(ok.ok, true);

  // Exact 256 KiB passes parser size pre-check; 256 KiB + 1 fails before parsing.
  const prefix = '{"a":"';
  const suffix = '"}';
  const exact256 = prefix + 'a'.repeat(DOT_PROPOSAL_MAX_BYTES - prefix.length - suffix.length) + suffix;
  assert.equal(parseStrictProposalJson(exact256).ok, true);
  const over256 = prefix + 'a'.repeat(DOT_PROPOSAL_MAX_BYTES - prefix.length - suffix.length + 1) + suffix;
  const overRes = validateProposalEnvelope(over256);
  assert.equal(overRes.ok, false);
  assert.match(overRes.issues[0].message, /256 KiB/);

  // Multi-byte UTF-8 size check (Chinese characters are 3 UTF-8 bytes each).
  const multiByteOver = prefix + '汉'.repeat(90_000) + suffix;
  assert.equal(multiByteOver.length < DOT_PROPOSAL_MAX_BYTES, true);
  assert.equal(parseStrictProposalJson(multiByteOver).ok, false);

  // Duplicate keys at top level, operation level, and nested edit.fields level.
  for (const raw of [
    '{"schemaVersion":1,"schemaVersion":1}',
    `{"schemaVersion":1,"proposalId":"550e8400-e29b-41d4-a716-446655440000","termId":"t","targetWeek":"2027-01-04","summary":"s","snapshotId":"660e8400-e29b-41d4-a716-446655440000","operations":[{"action":"archive","taskId":"a","taskId":"b","reason":"r"}]}`,
    `{"schemaVersion":1,"proposalId":"550e8400-e29b-41d4-a716-446655440000","termId":"t","targetWeek":"2027-01-04","summary":"s","snapshotId":"660e8400-e29b-41d4-a716-446655440000","operations":[{"action":"edit","taskId":"a","reason":"r","fields":{"title":"x","title":"y"}}]}`,
  ]) {
    const res = validateProposalEnvelope(raw);
    assert.equal(res.ok, false);
    assert.match(res.issues[0].message, /重复键/);
    assert.ok(typeof res.issues[0].line === 'number' && typeof res.issues[0].column === 'number');
  }

  // Prototype pollution and forbidden privileged fields must be rejected without mutating Object.prototype.
  const protoJson = `{"schemaVersion":1,"__proto__":{"polluted":true},"actor":"human","approved":true,"done":true,"patch":[],"changes":[],"budget":999,"proposalId":"550e8400-e29b-41d4-a716-446655440000","termId":"term-test","targetWeek":"2027-01-04","summary":"s","snapshotId":"660e8400-e29b-41d4-a716-446655440000","operations":[{"action":"archive","taskId":"t1","reason":"r"}]}`;
  const protoRes = validateProposalEnvelope(protoJson);
  assert.equal(protoRes.ok, false);
  assert.equal(({}).polluted, undefined);
  for (const field of ['$.__proto__', '$.actor', '$.approved', '$.done', '$.patch', '$.changes', '$.budget']) {
    assert.ok(protoRes.issues.some(issue => issue.path === field), `missing issue for ${field}`);
  }

  // Operations count bounds: 0 and 101 rejected; 100 accepted.
  assert.equal(validateProposalEnvelope(JSON.stringify(baseEnvelope([]))).ok, false);
  assert.equal(validateProposalEnvelope(JSON.stringify(baseEnvelope(
    Array.from({ length: 101 }, (_, i) => ({ action: 'archive', taskId: `t-${i}`, reason: 'r' })),
  ))).ok, false);
  assert.equal(validateProposalEnvelope(JSON.stringify(baseEnvelope(
    Array.from({ length: 100 }, (_, i) => ({ action: 'archive', taskId: `t-${i}`, reason: 'r' })),
  ))).ok, true);

  // Field bounds: non-integer estimateMinutes, non-Monday dates, empty/overlong titles, notes, reasons, non-UUID create taskId.
  const badOps = validateProposalEnvelope(JSON.stringify(baseEnvelope([
    { action: 'reschedule', taskId: 't-1', targetWeek: '2027-01-05', reason: '   ' },
    { action: 'create', taskId: 'not-a-uuid', courseId: 'school-0', week: '2027-01-04', title: '', estimateMinutes: 30.5, reason: 'ok' },
    { action: 'edit', taskId: 't-2', reason: 'ok', fields: { done: true, estimateMinutes: 10_081, notes: 'x'.repeat(10_001) } },
    { action: 'merge', taskId: 'same', targetTaskId: 'same', reason: 'ok' },
    { action: 'unknownAction', taskId: 't-3', reason: 'ok' },
  ])));
  assert.equal(badOps.ok, false);
  for (const expectedPath of [
    '$.operations[0].reason',
    '$.operations[0].targetWeek',
    '$.operations[1].taskId',
    '$.operations[1].title',
    '$.operations[1].estimateMinutes',
    '$.operations[2].fields.done',
    '$.operations[2].fields.estimateMinutes',
    '$.operations[2].fields.notes',
    '$.operations[3].targetTaskId',
    '$.operations[4].action',
  ]) {
    assert.ok(badOps.issues.some(issue => issue.path === expectedPath), `expected error path ${expectedPath}`);
  }
});

test('simulator executes all six operations sequentially, tracks load feasibility, and enforces invariants', () => {
  const { data, term } = academic();
  const currentWeek = '2026-12-28';
  const targetWeek = '2027-01-04';
  const pastWeek = '2026-12-21';
  term.from = '2026-12-01';
  term.through = '2027-02-28';
  const saved = plan(data, 600);
  saved.week = targetWeek;
  saved.budget = calculateBudget(targetWeek, saved.minutes, saved.beforeExam, data.exams, data.settings);
  data.plans.push(saved);
  data.sessions.push(record('sess-cur', 'school-0', 40, currentWeek));

  data.prepTasks = [
    { id: 'backlog-move', courseId: 'school-0', termId: term.id, week: pastWeek, title: '补做极限导数', notes: '', done: false, position: 0, estimateMinutes: 60 },
    { id: 'cur-defer', courseId: 'school-0', termId: term.id, week: currentWeek, title: '本周积分综合', notes: '', done: false, position: 0, estimateMinutes: 90 },
    { id: 'cur-done', courseId: 'school-0', termId: term.id, week: currentWeek, title: '已完成习题', notes: '', done: true, position: 1, estimateMinutes: 45 },
    { id: 'next-edit', courseId: 'school-0', termId: term.id, week: targetWeek, title: '微分方程初稿', notes: '原备注', done: false, position: 0, estimateMinutes: 80 },
    { id: 'next-done-tie-1', courseId: 'school-0', termId: term.id, week: targetWeek, title: '提前完成 A', notes: '', done: true, position: 1 },
    { id: 'next-done-tie-2', courseId: 'school-0', termId: term.id, week: targetWeek, title: '提前完成 B', notes: '', done: true, position: 1 },
    { id: 'dup-source', courseId: 'school-1', termId: term.id, week: pastWeek, title: '重复听力训练', notes: '', done: false, position: 0, estimateMinutes: 30 },
    { id: 'dup-target', courseId: 'school-1', termId: term.id, week: targetWeek, title: '真题听力精听', notes: '', done: false, position: 0, estimateMinutes: 60 },
    { id: 'obsolete-task', courseId: 'school-1', termId: term.id, week: pastWeek, title: '低价值抄写', notes: '', done: false, position: 1, estimateMinutes: 40 },
    { id: 'untouched-task', courseId: 'school-2', termId: term.id, week: targetWeek, title: '指针练习', notes: '', done: false, position: 0, estimateMinutes: 50 },
  ];

  const createdId = randomUUID();
  const snapshotId = '660e8400-e29b-41d4-a716-446655440000';
  const context = {
    snapshotId,
    termId: term.id,
    targetWeek,
    currentWeek,
    asOfMs: Date.parse('2027-01-03T21:30:00+08:00'),
    timezone: 'Asia/Shanghai',
    tombstones: ['deadbeef-dead-4eef-8eef-deadbeef0001'],
  };

  const parsed = validateProposalEnvelope(JSON.stringify(baseEnvelope([
    { action: 'reschedule', taskId: 'backlog-move', targetWeek, reason: '补齐前置导数练习' },
    { action: 'reschedule', taskId: 'cur-defer', targetWeek, reason: '周日晚结转至下周' },
    { action: 'create', taskId: createdId, courseId: 'school-0', week: targetWeek, title: '闭卷小测验收', notes: '限时 45 分钟', estimateMinutes: 45, reason: '增加独立闭卷证据' },
    { action: 'edit', taskId: 'next-edit', fields: { title: '微分方程一阶线性专题', estimateMinutes: 75 }, reason: '收敛练习范围与估时' },
    { action: 'merge', taskId: 'dup-source', targetTaskId: 'dup-target', reason: '与真题精听合并' },
    { action: 'archive', taskId: 'obsolete-task', reason: '考试不考机械抄写' },
    { action: 'reorder', courseId: 'school-0', week: targetWeek, taskIds: [createdId, 'backlog-move', 'next-edit', 'cur-defer'], reason: '先验收前置与补学再推进新课' },
  ], { termId: term.id, targetWeek, snapshotId })));
  assert.equal(parsed.ok, true);

  const sim = simulateDotProposal(parsed.proposal, data, context);
  assert.equal(sim.ok, true);
  // Carryover vs defer classification on Sunday night, while canonical effects stay pure business data.
  assert.equal(sim.preview.items[0].classification, 'carryover');
  assert.equal(sim.preview.items[1].classification, 'defer');
  assert.equal(sim.preview.unchangedTaskCount, 5);
  assert.equal(sim.effects.tasks.length, 6);
  // Completed items at position 1 kept position 1; movable slots [0, 2, 3, 4] assigned in requested order!
  const byId = new Map(sim.effects.tasks.map(item => [item.id, item.after]));
  assert.deepEqual(
    [createdId, 'backlog-move', 'next-edit', 'cur-defer'].map(id => byId.get(id).position),
    [0, 2, 3, 4],
  );
  assert.equal(byId.get('dup-source').disposition, 'merged');
  assert.equal(byId.get('dup-source').mergedInto, 'dup-target');
  assert.equal(byId.get('obsolete-task').disposition, 'archived');

  // Re-simulating on Monday morning (currentWeek = targetWeek) produces bit-for-bit identical canonical effects!
  const mondaySim = simulateDotProposal(parsed.proposal, data, {
    ...context,
    currentWeek: targetWeek,
    asOfMs: Date.parse('2027-01-04T08:00:00+08:00'),
  });
  assert.equal(mondaySim.ok, true);
  assert.deepEqual(mondaySim.effects, sim.effects);
  assert.equal(mondaySim.preview.items[1].classification, 'carryover');

  // Tombstone UUID reuse is rejected.
  const tombstoneAttempt = validateProposalEnvelope(JSON.stringify(baseEnvelope([
    { action: 'create', taskId: 'DEADBEEF-DEAD-4EEF-8EEF-DEADBEEF0001', courseId: 'school-0', week: targetWeek, title: '重用墓碑', reason: '非法重用' },
  ], { termId: term.id, targetWeek, snapshotId })));
  assert.equal(tombstoneAttempt.ok, true);
  const tombSim = simulateDotProposal(tombstoneAttempt.proposal, data, context);
  assert.equal(tombSim.ok, false);
  assert.match(tombSim.issues[0].message, /墓碑/);

  // Reorder collision between movable and completed (or duplicate movable) returns group and colliding IDs.
  const collideData = structuredClone(data);
  collideData.prepTasks.find(t => t.id === 'next-edit').position = 1; // collides with next-done-tie-1 & 2 at pos 1
  const reorderAttempt = validateProposalEnvelope(JSON.stringify(baseEnvelope([
    { action: 'create', taskId: createdId, courseId: 'school-0', week: targetWeek, title: '新增项', reason: '新增' },
    { action: 'reorder', courseId: 'school-0', week: targetWeek, taskIds: [createdId, 'next-edit'], reason: '重排' },
  ], { termId: term.id, targetWeek, snapshotId })));
  assert.equal(reorderAttempt.ok, true);
  const collideSim = simulateDotProposal(reorderAttempt.proposal, collideData, context);
  assert.equal(collideSim.ok, false);
  assert.match(collideSim.issues[0].message, /school-0 · 2027-01-04/);
  assert.match(collideSim.issues[0].message, /next-edit/);
  assert.match(collideSim.issues[0].message, /next-done-tie-1/);

  // Multiple substantive edits on same task, editing completed task, and archiving a merge target are rejected.
  for (const ops of [
    [
      { action: 'edit', taskId: 'next-edit', fields: { title: '第一次' }, reason: 'r1' },
      { action: 'edit', taskId: 'next-edit', fields: { notes: '第二次' }, reason: 'r2' },
    ],
    [
      { action: 'edit', taskId: 'cur-done', fields: { title: '改已完成项' }, reason: '非法' },
    ],
    [
      { action: 'merge', taskId: 'dup-source', targetTaskId: 'dup-target', reason: '先合并' },
      { action: 'archive', taskId: 'dup-target', reason: '再归档目标' },
    ],
  ]) {
    const env = validateProposalEnvelope(JSON.stringify(baseEnvelope(ops, { termId: term.id, targetWeek, snapshotId })));
    assert.equal(env.ok, true);
    assert.equal(simulateDotProposal(env.proposal, data, context).ok, false);
  }

  // P3-1: uppercase UUID create + merge.targetTaskId + reorder normalize consistently; mixed-case self-merge rejected;
  // legacy existing uppercase-UUID task and non-UUID mixed-case IDs stay compatible.
  const upperCreatedId = randomUUID().toUpperCase();
  const lowerCreatedId = upperCreatedId.toLowerCase();
  const mixedSelfMerge = validateProposalEnvelope(JSON.stringify(baseEnvelope([
    { action: 'merge', taskId: upperCreatedId, targetTaskId: lowerCreatedId, reason: '大小写同ID自合并' },
  ], { termId: term.id, targetWeek, snapshotId })));
  assert.equal(mixedSelfMerge.ok, false);

  const upperMergeEnv = validateProposalEnvelope(JSON.stringify(baseEnvelope([
    { action: 'create', taskId: upperCreatedId, courseId: 'school-1', week: targetWeek, title: '大写UUID新建', estimateMinutes: 30, reason: '新建合并目标' },
    { action: 'merge', taskId: 'dup-source', targetTaskId: upperCreatedId, reason: '合并到大写UUID新建项' },
    { action: 'reorder', courseId: 'school-1', week: targetWeek, taskIds: [upperCreatedId, 'dup-target'], reason: '大写UUID重排' },
  ], { termId: term.id, targetWeek, snapshotId })));
  assert.equal(upperMergeEnv.ok, true);
  assert.equal(upperMergeEnv.proposal.operations[0].taskId, lowerCreatedId);
  assert.equal(upperMergeEnv.proposal.operations[1].targetTaskId, lowerCreatedId);
  assert.equal(upperMergeEnv.proposal.operations[2].taskIds[0], lowerCreatedId);
  const upperMergeSim = simulateDotProposal(upperMergeEnv.proposal, data, context);
  assert.equal(upperMergeSim.ok, true);
  assert.equal(upperMergeSim.effects.tasks.find(t => t.id === 'dup-source').after.mergedInto, lowerCreatedId);

  const legacyData = structuredClone(data);
  const legacyUpperUuid = 'DDDDDDDD-DDDD-4DDD-8DDD-DDDDDDDDDDDD';
  legacyData.prepTasks.push(
    { id: legacyUpperUuid, courseId: 'school-2', termId: term.id, week: targetWeek, title: '既有大写UUID任务', notes: '', done: false, position: 1, estimateMinutes: 20 },
    { id: 'Task-Mixed-Case', courseId: 'school-2', termId: term.id, week: targetWeek, title: '非UUID混合大小写任务', notes: '', done: false, position: 2, estimateMinutes: 20 },
  );
  const legacyEnv = validateProposalEnvelope(JSON.stringify(baseEnvelope([
    { action: 'edit', taskId: legacyUpperUuid, fields: { title: '既有大写UUID编辑后' }, reason: '兼容既有大写UUID' },
    { action: 'edit', taskId: 'Task-Mixed-Case', fields: { title: '非UUID大小写保留' }, reason: '保留非UUID大小写' },
    { action: 'reorder', courseId: 'school-2', week: targetWeek, taskIds: ['Task-Mixed-Case', legacyUpperUuid, 'untouched-task'], reason: '混合重排' },
  ], { termId: term.id, targetWeek, snapshotId })));
  assert.equal(legacyEnv.ok, true);
  assert.equal(legacyEnv.proposal.operations[1].taskId, 'Task-Mixed-Case');
  const legacySim = simulateDotProposal(legacyEnv.proposal, legacyData, context);
  assert.equal(legacySim.ok, true);
  assert.ok(legacySim.effects.tasks.some(t => t.id === legacyUpperUuid && t.after.title === '既有大写UUID编辑后'));
  assert.ok(legacySim.effects.tasks.some(t => t.id === 'Task-Mixed-Case' && t.after.title === '非UUID大小写保留'));

  // P3-2: unaffected over-budget course does not emit a course risk in TS (matching SQL v_c = any(v_courses)).
  const riskData = structuredClone(data);
  riskData.prepTasks.find(t => t.id === 'untouched-task').estimateMinutes = 2000; // school-2 over budget in targetWeek
  const school0OnlyEnv = validateProposalEnvelope(JSON.stringify(baseEnvelope([
    { action: 'edit', taskId: 'next-edit', fields: { title: '仅改 school-0' }, reason: '不影响 school-2' },
  ], { termId: term.id, targetWeek, snapshotId })));
  assert.equal(school0OnlyEnv.ok, true);
  const riskSim = simulateDotProposal(school0OnlyEnv.proposal, riskData, context);
  assert.equal(riskSim.ok, true);
  const targetLoad = riskSim.preview.load.find(w => w.week === targetWeek);
  assert.equal(targetLoad.courses.find(c => c.courseId === 'school-2').status, 'over_budget');
  assert.equal(riskSim.preview.risks.some(r => r.includes('课程 school-2')), false);
});

import { readFile } from 'node:fs/promises';
import { result as makeResult, sharedExam } from './fixtures/academic.mjs';
import { deskDatabase, userA, userB } from './fixtures/desk-db.mjs';
import { diff, materialize } from '../src/features/desk/entities.ts';
import { backlogTasks, historyForWeek, initialPlanningWeek, organizedPositions, planningWeekAt } from '../src/features/prep/rolling.ts';
import { shiftDay } from '../src/features/study/time.ts';
import { dotSnapshot } from '../src/features/dot/snapshot.ts';

function computeFutureFixtureWeeks() {
  const knownSunday = Date.parse('2027-01-03T21:00:00+08:00');
  const offset = Math.max(0, Math.ceil((Date.now() - knownSunday + 86_400_000) / 604_800_000) * 7);
  const sundayAt = knownSunday + offset * 86_400_000;
  const currentWeek = shiftDay('2026-12-28', offset);
  const pastWeek = shiftDay(currentWeek, -7);
  const targetWeek = shiftDay(currentWeek, 7);
  const futureWeek = shiftDay(currentWeek, 14);
  return { sundayAt, mondayMorning: sundayAt + 11 * 3_600_000, sundayLate: sundayAt + 3_600_000, pastWeek, currentWeek, targetWeek, futureWeek };
}

test('SQL security rollback suite, server whitelist table, snapshot scope, and cropped read-set conflicts', async () => {
  const fixture = await deskDatabase();
  try {
    await fixture.db.exec(await readFile('supabase/tests/rls_rollback.sql', 'utf8'));

    const { sundayAt, pastWeek, currentWeek, targetWeek, futureWeek } = computeFutureFixtureWeeks();
    const { data, term } = academic();
    term.from = shiftDay(currentWeek, -35);
    term.through = shiftDay(currentWeek, 63);
    const savedPlan = plan(data, 400);
    savedPlan.week = targetWeek;
    savedPlan.budget = calculateBudget(targetWeek, savedPlan.minutes, savedPlan.beforeExam, data.exams, data.settings);
    data.plans.push(savedPlan);
    data.prepTasks = [
      { id: 'math-past', courseId: 'school-0', termId: term.id, week: pastWeek, title: '导数补学', notes: '参考 https://example.test/private-link', done: false, position: 0 },
      { id: 'math-cur', courseId: 'school-0', termId: term.id, week: currentWeek, title: '积分周练', notes: '', done: false, position: 0 },
      { id: 'math-done', courseId: 'school-0', termId: term.id, week: currentWeek, title: '已完成微积分', notes: '', done: true, position: 1 },
      { id: 'math-next-a', courseId: 'school-0', termId: term.id, week: targetWeek, title: '级数专题 A', notes: '', done: false, position: 0 },
      { id: 'math-next-b', courseId: 'school-0', termId: term.id, week: targetWeek, title: '级数专题 B', notes: '', done: false, position: 1 },
      { id: 'en-cur', courseId: 'school-1', termId: term.id, week: currentWeek, title: '英语阅读独立项', notes: '', done: false, position: 0 },
      { id: 'tombstone-seed', courseId: 'school-0', termId: term.id, week: targetWeek, title: '旧删除项', notes: '', done: false, position: 2 },
    ];
    const tombId = '12345678-1234-4234-8234-1234567890ab';
    data.prepTasks[6].id = tombId;

    for (const u of [userA, userB]) {
      await fixture.commit(u, randomUUID(), diff([], data));
    }
    // Delete tombId on userA before enabling Rolling Prep so a real prepTasks tombstone exists.
    const preRows = await fixture.snapshot(userA);
    const withoutTomb = materialize(preRows);
    withoutTomb.prepTasks = withoutTomb.prepTasks.filter(t => t.id !== tombId);
    await fixture.commit(userA, randomUUID(), diff(preRows, withoutTomb));

    const initialEstimates = { 'math-past': 60, 'math-cur': 60, 'math-next-a': 50, 'math-next-b': 50, 'en-cur': 45 };
    for (const u of [userA, userB]) {
      await fixture.db.query('select desk_private.enable_rolling_prep($1)', [u]);
      const defaultRead = (await fixture.as(u, 'select public.desk_dot_read($1,$2,$3) as r', [null, null, false])).rows[0].r;
      assert.equal(defaultRead.dotWritesEnabled, false);
      await fixture.db.query('select desk_private.set_dot_proposal_writes($1,true)', [u]);
      const r0 = await fixture.snapshot(u);
      const d0 = materialize(r0);
      for (const [tid, mins] of Object.entries(initialEstimates)) {
        const task = d0.prepTasks.find(t => t.id === tid);
        if (task) task.estimateMinutes = mins;
      }
      const estChanges = diff(r0, d0);
      await fixture.as(u, 'select public.desk_commit_v2($1,$2,$3)', [
        randomUUID(),
        JSON.stringify(estChanges),
        JSON.stringify({ type: 'manual', actions: estChanges.map(c => ({ id: c.id, expected: c.expected, action: 'edit' })) }),
      ]);
      await fixture.db.query('update desk_private.prep_coverage set last_accepted_at=$2 where user_id=$1',
        [u, new Date(sundayAt).toISOString()]);
    }

    // Cannot forge voided via desk_commit_v2 restore or manual.
    const snapBefore = await fixture.snapshot(userA);
    await assert.rejects(
      fixture.as(userA, 'select public.desk_commit_v2($1,$2,$3)', [
        randomUUID(),
        JSON.stringify([{
          kind: 'prepTasks', id: 'forged-void', expected: null, ordinal: 99, deleted: false,
          payload: { id: 'forged-void', courseId: 'school-0', termId: term.id, week: targetWeek, title: '伪造 voided', notes: '', done: false, position: 9, disposition: 'voided', reason: '伪造' },
        }]),
        JSON.stringify({ type: 'restore', actions: [{ id: 'forged-void', expected: null, action: 'create' }] }),
      ]),
      { code: '22023' },
    );

    assert.deepEqual(await fixture.snapshot(userA), snapBefore);

    const readDot = async (u, bind = false, tId = null, wk = null) =>
      (await fixture.as(u, 'select public.desk_dot_read($1,$2,$3) as r', [tId, wk, bind])).rows[0].r;
    const previewRpc = async (u, raw) =>
      (await fixture.as(u, 'select public.desk_dot_preview($1) as r', [raw])).rows[0].r;
    const cmdRpc = async (u, opId, cmd) =>
      (await fixture.as(u, 'select public.desk_dot_command($1,$2::jsonb) as r', [opId, JSON.stringify(cmd)])).rows[0].r;
    const detailRpc = async (u, propId) =>
      (await fixture.as(u, 'select public.desk_dot_proposal($1) as r', [propId])).rows[0].r;

    const obs = await readDot(userA, true, term.id, targetWeek);
    assert.ok(obs.snapshotId);
    // Ordinary refresh never swaps or mutates original snapshotId.
    assert.equal((await readDot(userA, false, term.id, targetWeek)).snapshotId, null);

    const matrix = baseEnvelope(Array.from({length:32}, (_, i) => ({
      action:'create', taskId:randomUUID(), courseId:term.courses[i % 4].subjectId,
      week:shiftDay(targetWeek, 7 * Math.floor(i / 4)), title:'合成任务 ' + i, reason:'八周计划',
    })), {termId:term.id,targetWeek,snapshotId:obs.snapshotId,proposalId:randomUUID()});
    const bulk = JSON.stringify(matrix);
    assert.equal(validateProposalEnvelope(bulk).ok,true);
    const matrixPreview = await previewRpc(userA,bulk);
    assert.equal(matrixPreview.preview.affectedCourseIds.length,4);
    assert.equal(matrixPreview.preview.affectedWeeks.length,8);
    assert.equal(matrixPreview.effects.tasks.length,32);

    // Server whitelist rejections (table-driven).
    const badPayloads = [
      '{"a":"' + 'x'.repeat(262_145) + '"}',
      `{"schemaVersion":1,"schemaVersion":1,"proposalId":"${randomUUID()}","termId":"${term.id}","targetWeek":"${targetWeek}","summary":"s","snapshotId":"${obs.snapshotId}","operations":[{"action":"archive","taskId":"math-past","reason":"r"}]}`,
      JSON.stringify(baseEnvelope([{ action: 'archive', taskId: 'math-past', reason: 'r' }], { termId: term.id, targetWeek, snapshotId: obs.snapshotId, approved: true })),
      JSON.stringify(baseEnvelope([{ action: 'edit', taskId: 'math-done', fields: { title: '改已完成' }, reason: 'r' }], { termId: term.id, targetWeek, snapshotId: obs.snapshotId })),
      JSON.stringify(baseEnvelope([{ action: 'create', taskId: tombId, courseId: 'school-0', week: targetWeek, title: '重用墓碑', reason: 'r' }], { termId: term.id, targetWeek, snapshotId: obs.snapshotId })),
      JSON.stringify(baseEnvelope([
        { action: 'merge', taskId: 'math-past', targetTaskId: 'math-cur', reason: 'r1' },
        { action: 'merge', taskId: 'math-cur', targetTaskId: 'math-past', reason: 'cycle' },
      ], { termId: term.id, targetWeek, snapshotId: obs.snapshotId })),
      JSON.stringify(baseEnvelope([{ action: 'merge', taskId: 'math-past', targetTaskId: 'en-cur', reason: '跨课程合并' }], { termId: term.id, targetWeek, snapshotId: obs.snapshotId })),
      // Wrong snapshotId, cross-account snapshotId, wrong targetWeek
      JSON.stringify(baseEnvelope([{ action: 'archive', taskId: 'math-past', reason: 'r' }], { termId: term.id, targetWeek, snapshotId: randomUUID() })),
      JSON.stringify(baseEnvelope([{ action: 'archive', taskId: 'math-past', reason: 'r' }], { termId: term.id, targetWeek: futureWeek, snapshotId: obs.snapshotId })),
    ];
    for (const raw of badPayloads) {
      await assert.rejects(cmdRpc(userA, randomUUID(), { type: 'save', proposalJson: raw }), { code: '22023' });
    }
    // Cross-account userB trying to use userA's snapshotId is rejected.
    await assert.rejects(
      cmdRpc(userB, randomUUID(), {
        type: 'save',
        proposalJson: JSON.stringify(baseEnvelope([{ action: 'archive', taskId: 'math-past', reason: 'r' }], { termId: term.id, targetWeek, snapshotId: obs.snapshotId })),
      }),
      { code: '22023' },
    );
    // Missing budget coverage in manifest is rejected rather than backfilled from live desk_entities.
    const strippedObs = await readDot(userA, true, term.id, targetWeek);
    await fixture.db.query(
      "update desk_private.dot_snapshots set manifest = jsonb_set(manifest, '{budgetVersions}', (manifest->'budgetVersions') - $2) where id = $1",
      [strippedObs.snapshotId, futureWeek],
    );
    await assert.rejects(
      cmdRpc(userA, randomUUID(), {
        type: 'save',
        proposalJson: JSON.stringify(baseEnvelope([
          { action: 'reschedule', taskId: 'math-next-b', targetWeek: futureWeek, reason: '后移后续路线' },
        ], { proposalId: randomUUID(), termId: term.id, targetWeek, snapshotId: strippedObs.snapshotId })),
      }),
      { code: '22023' },
    );

    // Client TypeScript preview and server SQL preview produce identical effects & load feasibility.
    const validProposalId = randomUUID();
    const validJson = JSON.stringify(baseEnvelope([
      { action: 'reschedule', taskId: 'math-past', targetWeek, reason: '补齐导数前置' },
      { action: 'reschedule', taskId: 'math-next-b', targetWeek: futureWeek, reason: '后移级数 B 留出预算' },
      { action: 'edit', taskId: 'math-next-a', fields: { estimateMinutes: 65 }, reason: '按题量上调估时' },
    ], { proposalId: validProposalId, termId: term.id, targetWeek, snapshotId: obs.snapshotId }));

    const clientParsed = validateProposalEnvelope(validJson);
    assert.equal(clientParsed.ok, true);
    const clientSnap = dotSnapshot({ state: 'verified', observation: obs, pendingCount: 0 }, null, null, sundayAt);
    const clientSim = simulateDotProposal(clientParsed.proposal, materialize(obs.rows), {
      snapshotId: obs.snapshotId, termId: term.id, targetWeek, currentWeek,
      asOfMs: sundayAt, timezone: clientSnap.timezone, tombstones: [tombId],
    });
    assert.equal(clientSim.ok, true);

    const serverPrev = await previewRpc(userA, validJson);
    assert.equal(serverPrev.ok, true);
    assert.deepEqual(serverPrev.effects, clientSim.effects);
    assert.deepEqual(serverPrev.preview.load, clientSim.preview.load);

    // Save pending proposal: business rows in desk_entities remain byte-for-bit identical!
    const beforeSaveRows = await fixture.snapshot(userA);
    const saveOpId = randomUUID();
    const saved = await cmdRpc(userA, saveOpId, { type: 'save', proposalJson: validJson, expectedEffects: serverPrev.effects });
    assert.equal(saved.status, 'pending');
    assert.deepEqual(await fixture.snapshot(userA), beforeSaveRows);
    await assert.rejects(cmdRpc(userA,saveOpId,{type:'save',proposalJson:validJson,expectedEffects:{tasks:[]}}),{code:'22023'});
    assert.equal(await detailRpc(userB,validProposalId),null);
    const foreignReceipt = (await fixture.as(userB,'select public.desk_dot_receipt($1) as r',[saveOpId])).rows[0].r;
    assert.equal(foreignReceipt.found,false);
    // Same proposalId + identical canonical content is idempotent; different content with same proposalId rejects.
    assert.equal((await cmdRpc(userA, randomUUID(), { type: 'save', proposalJson: validJson })).idempotentReplay, true);
    await assert.rejects(
      cmdRpc(userA, randomUUID(), {
        type: 'save',
        proposalJson: JSON.stringify(baseEnvelope([{ action: 'archive', taskId: 'math-past', reason: '异文同 ID' }],
          { proposalId: validProposalId, termId: term.id, targetWeek, snapshotId: obs.snapshotId })),
      }),
      { code: '22023' },
    );

    // Expiring and cleaning the temporary 7-day dot_snapshots row does NOT break the saved pending proposal!
    // Unrelated changes (Study timer, self-study session, English task completion, English result, unrelated week plan) also DO NOT conflict!
    await fixture.db.query("update desk_private.dot_snapshots set expires_at = $2::timestamptz - interval '1 second' where id = $1",
      [obs.snapshotId, new Date(sundayAt).toISOString()]);
    await readDot(userA, false, term.id, targetWeek); // triggers expiry cleanup of obs.snapshotId
    assert.equal((await fixture.db.query('select count(*)::int as c from desk_private.dot_snapshots where id=$1', [obs.snapshotId])).rows[0].c, 0);

    const rowsUnrelated = await fixture.snapshot(userA);
    const unrelatedData = materialize(rowsUnrelated);
    unrelatedData.timer = { id: 'unrelated-timer', subjectId: 'self-0', day: currentWeek, startedAt: sundayAt, elapsedMs: 120000, runningSince: null };
    unrelatedData.sessions.push(record('self-session', 'self-0', 90, currentWeek));
    unrelatedData.academic.results.push(makeResult('en-res', 'school-1', currentWeek, 88, { termId: term.id, at: sundayAt }));
    const unrelatedPlan = plan(unrelatedData, 300);
    unrelatedPlan.week = shiftDay(currentWeek, 21);
    unrelatedPlan.budget = calculateBudget(unrelatedPlan.week, unrelatedPlan.minutes, unrelatedPlan.beforeExam, unrelatedData.exams, unrelatedData.settings);
    unrelatedData.plans.push(unrelatedPlan);
    await fixture.as(userA, 'select public.desk_commit_v2($1,$2,$3)', [
      randomUUID(), JSON.stringify(diff(rowsUnrelated, unrelatedData)), JSON.stringify({ type: 'business' }),
    ]);
    const rowsEnDone = await fixture.snapshot(userA);
    const enDoneData = materialize(rowsEnDone);
    enDoneData.prepTasks.find(t => t.id === 'en-cur').done = true;
    const enChanges = diff(rowsEnDone, enDoneData);
    await fixture.as(userA, 'select public.desk_commit_v2($1,$2,$3)', [
      randomUUID(), JSON.stringify(enChanges),
      JSON.stringify({ type: 'manual', actions: [{ id: 'en-cur', expected: enChanges[0].expected, action: 'complete' }] }),
    ]);

    const cleanDetail = await detailRpc(userA, validProposalId);
    assert.equal(cleanDetail.stale, false);
    assert.deepEqual(cleanDetail.conflicts, []);

    // Now trigger a true conflict: complete math-past (a task in the proposal).
    // Pending proposal derives stale=true, refuses apply (40001), and can still be rejected with 0 task writes!
    const rowsConflict = await fixture.snapshot(userA);
    const conflictData = materialize(rowsConflict);
    conflictData.prepTasks.find(t => t.id === 'math-past').done = true;
    const conflictChanges = diff(rowsConflict, conflictData);
    await fixture.as(userA, 'select public.desk_commit_v2($1,$2,$3)', [
      randomUUID(), JSON.stringify(conflictChanges),
      JSON.stringify({ type: 'manual', actions: [{ id: 'math-past', expected: conflictChanges[0].expected, action: 'complete' }] }),
    ]);

    const staleDetail = await detailRpc(userA, validProposalId);
    assert.equal(staleDetail.stale, true);
    assert.ok(staleDetail.conflicts.some(c => c.path === 'prep.tasks.math-past'));
    const rowsBeforeFailedApply = await fixture.snapshot(userA);
    await assert.rejects(
      cmdRpc(userA, randomUUID(), { type: 'apply', proposalId: validProposalId, expectedVersion: 1 }),
      { code: '40001' },
    );
    assert.deepEqual(await fixture.snapshot(userA), rowsBeforeFailedApply);

    const rejected = await cmdRpc(userA, randomUUID(), {
      type: 'reject', proposalId: validProposalId, expectedVersion: 1, reason: '任务已在其他设备完成，拒绝旧提案',
    });
    assert.equal(rejected.status, 'rejected');
    assert.deepEqual(await fixture.snapshot(userA), rowsBeforeFailedApply);

    // Also verify group insertion, budget change, exam change, and session load degradation conflicts.
    for (const scenario of ['groupInsert', 'budgetChange', 'examAdd', 'sessionOverload']) {
      const snap = await readDot(userA, true, term.id, targetWeek);
      const pid = randomUUID();
      const pjson = JSON.stringify(baseEnvelope([
        { action: 'edit', taskId: 'math-next-a', fields: { estimateMinutes: 150 }, reason: '测试冲突粒度' },
      ], { proposalId: pid, termId: term.id, targetWeek, snapshotId: snap.snapshotId }));
      await cmdRpc(userA, randomUUID(), { type: 'save', proposalJson: pjson });

      const curRows = await fixture.snapshot(userA);
      const curData = materialize(curRows);
      if (scenario === 'groupInsert') {
        const tail = Math.max(-1, ...curData.prepTasks
          .filter(t => t.termId === term.id && t.courseId === 'school-0' && t.week === targetWeek && (t.disposition ?? 'active') === 'active')
          .map(t => t.position));
        curData.prepTasks.push({
          id: 'inserted-' + randomUUID().slice(0, 8), courseId: 'school-0', termId: term.id,
          week: targetWeek, title: '同组并发新增', notes: '', done: false, position: tail + 1, estimateMinutes: 15,
        });
        const ch = diff(curRows, curData);
        await fixture.as(userA, 'select public.desk_commit_v2($1,$2,$3)', [
          randomUUID(), JSON.stringify(ch),
          JSON.stringify({ type: 'manual', actions: [{ id: ch[0].id, expected: null, action: 'create' }] }),
        ]);
      } else if (scenario === 'budgetChange') {
        const p = curData.plans.find(item => item.week === targetWeek);
        p.manual = [p.budget.allocatable - 10, 10, 0];
        p.revision += 1;
        await fixture.as(userA, 'select public.desk_commit_v2($1,$2,$3)', [
          randomUUID(), JSON.stringify(diff(curRows, curData)), JSON.stringify({ type: 'business' }),
        ]);
      } else if (scenario === 'examAdd') {
        curData.exams.push(sharedExam('school-0', shiftDay(targetWeek, 10), { id: 'exam-' + randomUUID().slice(0, 6) }));
        await fixture.as(userA, 'select public.desk_commit_v2($1,$2,$3)', [
          randomUUID(), JSON.stringify(diff(curRows, curData)), JSON.stringify({ type: 'business' }),
        ]);
      } else if (scenario === 'sessionOverload') {
        await fixture.db.query('update desk_private.prep_coverage set last_accepted_at=$2 where user_id=$1',
          [userA, new Date(sundayAt + 12 * 3_600_000).toISOString()]);
        curData.sessions.push(record('overload-sess', 'school-0', 360, targetWeek));
        await fixture.as(userA, 'select public.desk_commit_v2($1,$2,$3)', [
          randomUUID(), JSON.stringify(diff(curRows, curData)), JSON.stringify({ type: 'business' }),
        ]);
      }
      if (scenario === 'sessionOverload') {
        // Saving another proposal bound to the old observation also sees the budget conflict.
        const fromSunday = JSON.stringify({...JSON.parse(pjson), proposalId:randomUUID()});
        await assert.rejects(cmdRpc(userA,randomUUID(),{type:'save',proposalJson:fromSunday}),{code:'40001'});
      }
      const review = await detailRpc(userA, pid);
      assert.equal(review.stale, true, scenario);
      if (scenario === 'sessionOverload') {
        const savedLoad = review.preview.load.find(row => row.week === targetWeek);
        assert.equal(savedLoad.status, 'within_budget');
        assert.ok(review.liveRecordedSchoolMinutes[targetWeek] > savedLoad.schoolBudget - savedLoad.after.estimatedMinutes);
      }
      await assert.rejects(
        cmdRpc(userA, randomUUID(), { type: 'apply', proposalId: pid, expectedVersion: 1 }),
        { code: '40001' },
        `expected 40001 conflict for ${scenario}`,
      );
    }
  } finally {
    await fixture.db.close();
  }
});

test('Sunday 21:00 -> Monday 08:00 cross-week approval, 3/5 early rollover history, organize-then-reorder, safe undo voided denominators, and write pause', async () => {
  const fixture = await deskDatabase();
  try {
    const { sundayAt, sundayLate, mondayMorning, pastWeek, currentWeek, targetWeek } = computeFutureFixtureWeeks();
    const { data, term } = academic();
    term.from = shiftDay(currentWeek, -35);
    term.through = shiftDay(currentWeek, 49);
    // 5 tasks in currentWeek for school-0: 3 done, 2 incomplete; plus tasks in school-1 for full 6-op undo test.
    data.prepTasks = [
      { id: 'w-done-1', courseId: 'school-0', termId: term.id, week: currentWeek, title: '本周完成 1', notes: '', done: true, position: 0 },
      { id: 'w-done-2', courseId: 'school-0', termId: term.id, week: currentWeek, title: '本周完成 2', notes: '', done: true, position: 1 },
      { id: 'w-done-3', courseId: 'school-0', termId: term.id, week: currentWeek, title: '本周完成 3', notes: '', done: true, position: 2 },
      { id: 'w-open-4', courseId: 'school-0', termId: term.id, week: currentWeek, title: '待结转 4', notes: '含链接 https://example.test/keep-raw', done: false, position: 3 },
      { id: 'w-open-5', courseId: 'school-0', termId: term.id, week: currentWeek, title: '待结转 5', notes: '', done: false, position: 4 },
      // Duplicate colliding positions in school-1 targetWeek to verify organize -> re-read -> reorder!
      { id: 'c1-done', courseId: 'school-1', termId: term.id, week: targetWeek, title: '英语已完成占槽', notes: '', done: true, position: 1 },
      { id: 'c1-collide', courseId: 'school-1', termId: term.id, week: targetWeek, title: '英语位置冲突项', notes: '', done: false, position: 1 },
      { id: 'c1-other', courseId: 'school-1', termId: term.id, week: targetWeek, title: '英语常规项', notes: '', done: false, position: 2 },
      { id: 'c1-merge-src', courseId: 'school-1', termId: term.id, week: pastWeek, title: '英语旧重复项', notes: '', done: false, position: 0 },
      { id: 'c1-archive', courseId: 'school-1', termId: term.id, week: pastWeek, title: '英语过时项', notes: '', done: false, position: 1 },
    ];

    const test4Estimates = { 'w-open-4': 40, 'w-open-5': 50, 'c1-collide': 30, 'c1-other': 45 };
    // User A tests Sunday 21:30 early approval (3/5 preserved); User B tests Sunday 21:00 save -> Monday 08:00 cross-week approval + full 6-op undo!
    let userBV1OpId;
    for (const u of [userA, userB]) {
      const v1OpId = randomUUID();
      if (u === userB) userBV1OpId = v1OpId;
      await fixture.commit(u, v1OpId, diff([], data));
      await fixture.db.query('select desk_private.enable_rolling_prep($1)', [u]);
      await fixture.db.query('select desk_private.set_dot_proposal_writes($1,true)', [u]);
      const r0 = await fixture.snapshot(u);
      const d0 = materialize(r0);
      for (const [tid, mins] of Object.entries(test4Estimates)) {
        d0.prepTasks.find(t => t.id === tid).estimateMinutes = mins;
      }
      const estChanges = diff(r0, d0);
      await fixture.as(u, 'select public.desk_commit_v2($1,$2,$3)', [
        randomUUID(),
        JSON.stringify(estChanges),
        JSON.stringify({ type: 'manual', actions: estChanges.map(c => ({ id: c.id, expected: c.expected, action: 'edit' })) }),
      ]);
      await fixture.db.query('update desk_private.prep_coverage set started_at=$2, initial_week=$3, last_accepted_at=$4 where user_id=$1',
        [u, new Date(sundayAt - 5 * 86_400_000).toISOString(), currentWeek, new Date(sundayAt).toISOString()]);
      await fixture.db.query('update desk_private.prep_events set accepted_at=$2 where user_id=$1',
        [u, new Date(sundayAt - 5 * 86_400_000).toISOString()]);
    }

    const readDot = async (u, bind = false) =>
      (await fixture.as(u, 'select public.desk_dot_read($1,$2,$3) as r', [term.id, targetWeek, bind])).rows[0].r;
    const cmdRpc = async (u, opId, cmd) =>
      (await fixture.as(u, 'select public.desk_dot_command($1,$2::jsonb) as r', [opId, JSON.stringify(cmd)])).rows[0].r;

    // 1. User A: Sunday 21:00 snapshot, Sunday 21:30 early approval of moving 2 incomplete tasks to targetWeek.
    const snapA = await readDot(userA, true);
    const propA = randomUUID();
    await cmdRpc(userA, randomUUID(), {
      type: 'save',
      proposalJson: JSON.stringify(baseEnvelope([
        { action: 'reschedule', taskId: 'w-open-4', targetWeek, reason: '周日晚提前结转 4' },
        { action: 'reschedule', taskId: 'w-open-5', targetWeek, reason: '周日晚提前结转 5' },
      ], { proposalId: propA, termId: term.id, targetWeek, snapshotId: snapA.snapshotId })),
    });
    await fixture.db.query('update desk_private.prep_coverage set last_accepted_at=$2 where user_id=$1',
      [userA, new Date(sundayLate).toISOString()]);
    const appliedA = await cmdRpc(userA, randomUUID(), { type: 'apply', proposalId: propA, expectedVersion: 1 });
    assert.equal(appliedA.status, 'applied');
    assert.equal(appliedA.crossWeek, false);
    // Raw URL in task notes was NOT overwritten with redacted placeholder in desk_entities!
    const rawAfterA = materialize(await fixture.snapshot(userA));
    assert.equal(rawAfterA.prepTasks.find(t => t.id === 'w-open-4').notes, '含链接 https://example.test/keep-raw');

    // Advance User A to Monday 08:00: closed week W history MUST be 3/5 (moved: 2), NEVER 3/3!
    await fixture.db.query('update desk_private.prep_coverage set last_accepted_at=$2 where user_id=$1',
      [userA, new Date(mondayMorning).toISOString()]);
    const mondayObsA = await readDot(userA, false);
    assert.equal(mondayObsA.week, targetWeek);
    const weekWStatsA = mondayObsA.historyStats.find(w => w.week === currentWeek).courses.find(c => c.courseId === 'school-0');
    assert.deepEqual(weekWStatsA, { courseId: 'school-0', total: 5, done: 3, moved: 2, archived: 0, merged: 0 });

    // 2. User B: Reorder on colliding group fails first -> Prep organizePositions fixes collision -> Sunday 21:00 save -> Monday 08:00 cross-week approve -> Safe Undo!
    const snapB0 = await readDot(userB, true);
    await assert.rejects(
      cmdRpc(userB, randomUUID(), {
        type: 'save',
        proposalJson: JSON.stringify(baseEnvelope([
          { action: 'reorder', courseId: 'school-1', week: targetWeek, taskIds: ['c1-other', 'c1-collide'], reason: '尝试重排冲突组' },
        ], { proposalId: randomUUID(), termId: term.id, targetWeek, snapshotId: snapB0.snapshotId })),
      }),
      /c1-collide.*c1-done|整理本周排序/,
    );

    // Organize school-1 targetWeek via Phase 1 organizedPositions (c1-done stays at position 1; c1-collide->0, c1-other->2).
    const rowsB0 = await fixture.snapshot(userB);
    const dataB0 = materialize(rowsB0);
    const groupB = dataB0.prepTasks.filter(t => t.termId === term.id && t.courseId === 'school-1' && t.week === targetWeek);
    const org = organizedPositions(groupB);
    assert.deepEqual(org, [{ id: 'c1-collide', position: 0 }, { id: 'c1-other', position: 2 }]);
    const membersB = Object.fromEntries(rowsB0.filter(r => r.kind === 'prepTasks' && !r.deleted &&
      r.payload.courseId === 'school-1' && r.payload.week === targetWeek).map(r => [r.id, r.version]));
    for (const item of org) groupB.find(t => t.id === item.id).position = item.position;
    const orgChanges = diff(rowsB0, dataB0);
    await fixture.as(userB, 'select public.desk_commit_v2($1,$2,$3)', [
      randomUUID(), JSON.stringify(orgChanges),
      JSON.stringify({ type: 'manual', actions: orgChanges.map(c => ({ id: c.id, expected: c.expected, action: 'reorder', members: membersB })) }),
    ]);

    // Take fresh Sunday 21:00 planning snapshot on User B and save 6-operation proposal.
    const snapB = await readDot(userB, true);
    const newTaskId = randomUUID();
    const propB = randomUUID();
    const full6Json = JSON.stringify(baseEnvelope([
      { action: 'reschedule', taskId: 'w-open-4', targetWeek, reason: '结转高数任务 4' },
      { action: 'create', taskId: newTaskId, courseId: 'school-1', week: targetWeek, title: '英语闭卷阅读新测', estimateMinutes: 35, reason: '新增独立闭卷验收' },
      { action: 'edit', taskId: 'c1-other', fields: { title: '英语精读修订', notes: '补充计时要求', estimateMinutes: null }, reason: '修订标题并清空旧估时' },
      { action: 'merge', taskId: 'c1-merge-src', targetTaskId: 'c1-collide', reason: '合并重复训练' },
      { action: 'archive', taskId: 'c1-archive', reason: '归档低优练习' },
      { action: 'reorder', courseId: 'school-1', week: targetWeek, taskIds: [newTaskId, 'c1-other', 'c1-collide'], reason: '闭卷验收优先' },
    ], { proposalId: propB, termId: term.id, targetWeek, snapshotId: snapB.snapshotId }));

    await cmdRpc(userB, randomUUID(), { type: 'save', proposalJson: full6Json });
    const preApplySnapshotRows = await fixture.snapshot(userB);

    // Advance clock to Monday 08:00 (W+1) with NO intervening business edits -> cross-week apply SUCCEEDS!
    await fixture.db.query('update desk_private.prep_coverage set last_accepted_at=$2 where user_id=$1',
      [userB, new Date(mondayMorning).toISOString()]);
    const applyOpId = randomUUID();
    const appliedB = await cmdRpc(userB, applyOpId, { type: 'apply', proposalId: propB, expectedVersion: 1 });
    assert.equal(appliedB.status, 'applied');
    assert.equal(appliedB.crossWeek, true);
    // Receipt lookup & idempotent replay of same applyOpId work cleanly.
    const receiptLookup = (await fixture.as(userB, 'select public.desk_dot_receipt($1) as r', [applyOpId])).rows[0].r;
    assert.equal(receiptLookup.found, true);
    assert.deepEqual(receiptLookup.result, appliedB);
    assert.deepEqual(await cmdRpc(userB, applyOpId, { type: 'apply', proposalId: propB, expectedVersion: 1 }), appliedB);

    // Verify completed item c1-done stayed at position 1 while movable slots [0, 2, 3] went to [newTaskId, c1-other, c1-collide].
    const afterApplyData = materialize(await fixture.snapshot(userB));
    assert.equal(afterApplyData.prepTasks.find(t => t.id === 'c1-done').position, 1);
    assert.deepEqual(
      [newTaskId, 'c1-other', 'c1-collide'].map(id => afterApplyData.prepTasks.find(t => t.id === id).position),
      [0, 2, 3],
    );

    // Undo preview shows reverse-order items and canUndo=true.
    const undoPrev = (await fixture.as(userB, 'select public.desk_dot_undo_preview($1) as r', [propB])).rows[0].r;
    assert.equal(undoPrev.canUndo, true);
    assert.equal(undoPrev.items.length, 6);

    // Execute compensating Undo!
    const undoOpId = randomUUID();
    const undoneB = await cmdRpc(userB, undoOpId, {
      type: 'undo', proposalId: propB, expectedVersion: 2, reason: '演练整批补偿撤销',
    });
    assert.equal(undoneB.status, 'undone');
    assert.deepEqual(undoneB.voidedTaskIds, [newTaskId]);
    // Repeat undo with different operation_id is rejected; same operation_id returns original receipt.
    await assert.rejects(
      cmdRpc(userB, randomUUID(), { type: 'undo', proposalId: propB, expectedVersion: 2, reason: '重复撤销' }),
      { code: '40001' },
    );
    assert.deepEqual(
      await cmdRpc(userB, undoOpId, { type: 'undo', proposalId: propB, expectedVersion: 2, reason: '演练整批补偿撤销' }),
      undoneB,
    );

    // Verify every pre-existing task returned to its exact pre-apply semantic state, while newTaskId is voided (not deleted, not archived)!
    const normalizeTask = t => ({
      ...t,
      disposition: t.disposition ?? 'active',
      originalWeek: t.originalWeek ?? t.week,
      originBasis: t.originBasis ?? 'observed',
    });
    const afterUndoData = materialize(await fixture.snapshot(userB));
    const preApplyData = materialize(preApplySnapshotRows);
    assert.deepEqual(
      afterUndoData.prepTasks.filter(t => t.id !== newTaskId).map(normalizeTask),
      preApplyData.prepTasks.map(normalizeTask),
    );
    const voidedTask = afterUndoData.prepTasks.find(t => t.id === newTaskId);
    assert.equal(voidedTask.disposition, 'voided');
    assert.equal(voidedTask.done, false);

    // Verify voided task is excluded from backlog pool, execution/original/route denominators, and ordinary archived count,
    // while closed prior week (currentWeek) remains unchanged!
    assert.equal(backlogTasks(afterUndoData.prepTasks, { termId: term.id, courseId: 'school-1' }, shiftDay(targetWeek, 7)).some(t => t.id === newTaskId), false);
    const dotAfterUndo = await readDot(userB, false);
    const school1TargetExec = dotAfterUndo.historyStats.find(w => w.week === targetWeek).courses.find(c => c.courseId === 'school-1');
    // Only 3 active tasks in school-1 targetWeek (c1-done, c1-collide, c1-other); voided newTaskId is excluded!
    assert.deepEqual(school1TargetExec, { courseId: 'school-1', total: 3, done: 1, moved: 0, archived: 0, merged: 0 });
    const historyEvents = (await fixture.db.query(
      "select seq, item_index as \"itemIndex\", extract(epoch from accepted_at)*1000 as \"acceptedAt\", action, before_state as before, after_state as after from desk_private.prep_events where user_id=$1 and course_id='school-1' order by seq, item_index",
      [userB],
    )).rows;
    const initWk = initialPlanningWeek(sundayAt - 5 * 86_400_000, 'Asia/Shanghai');
    const wkTarget = planningWeekAt(initWk, mondayMorning, []);
    const coverage = {
      startedAt: sundayAt - 5 * 86_400_000,
      baseline: historyEvents.filter(e => e.action === 'baseline').map(e => e.after),
    };
    const nonBase = historyEvents.filter(e => e.action !== 'baseline');
    const closedPrior = historyForWeek({ termId: term.id, courseId: 'school-1' }, initWk, mondayMorning + 1000, coverage, nonBase);
    const currentRoute = historyForWeek({ termId: term.id, courseId: 'school-1' }, wkTarget, mondayMorning + 1000, coverage, nonBase);
    assert.equal(closedPrior.stats.route.total, 5);
    assert.equal(currentRoute.stats.route.total, 5); // 5 baseline tasks, 0 voided tasks counted, 0 archived!
    assert.equal(currentRoute.stats.route.archived, 0);
    assert.equal(currentRoute.stats.route.merged, 0);

    // 3. Unsafe Undo rejections: post-apply completion, post-apply group insert, and incoming merge into batch-created task!
    for (const unsafeCase of ['completed', 'groupInserted', 'incomingMerge']) {
      const s = await readDot(userB, true);
      const pid = randomUUID();
      const cid = randomUUID();
      await cmdRpc(userB, randomUUID(), {
        type: 'save',
        proposalJson: JSON.stringify(baseEnvelope([
          { action: 'create', taskId: cid, courseId: 'school-1', week: targetWeek, title: '测试不安全撤销', reason: '新建' },
        ], { proposalId: pid, termId: term.id, targetWeek, snapshotId: s.snapshotId })),
      });
      await cmdRpc(userB, randomUUID(), { type: 'apply', proposalId: pid, expectedVersion: 1 });

      const r0 = await fixture.snapshot(userB);
      const d0 = materialize(r0);
      let expectedConflictId = cid;
      if (unsafeCase === 'completed') {
        d0.prepTasks.find(t => t.id === cid).done = true;
        const ch = diff(r0, d0);
        await fixture.as(userB, 'select public.desk_commit_v2($1,$2,$3)', [
          randomUUID(), JSON.stringify(ch),
          JSON.stringify({ type: 'manual', actions: [{ id: cid, expected: ch[0].expected, action: 'complete' }] }),
        ]);
      } else if (unsafeCase === 'groupInserted') {
        expectedConflictId = 'extra-' + randomUUID().slice(0, 8);
        const tail = Math.max(-1, ...d0.prepTasks
          .filter(t => t.termId === term.id && t.courseId === 'school-1' && t.week === targetWeek && (t.disposition ?? 'active') === 'active')
          .map(t => t.position));
        d0.prepTasks.push({ id: expectedConflictId, courseId: 'school-1', termId: term.id, week: targetWeek, title: '后续新增', notes: '', done: false, position: tail + 1 });
        const ch = diff(r0, d0);
        await fixture.as(userB, 'select public.desk_commit_v2($1,$2,$3)', [
          randomUUID(), JSON.stringify(ch),
          JSON.stringify({ type: 'manual', actions: [{ id: expectedConflictId, expected: null, action: 'create' }] }),
        ]);
      } else if (unsafeCase === 'incomingMerge') {
        expectedConflictId = 'c1-merge-src';
        const srcTask = d0.prepTasks.find(t => t.id === expectedConflictId);
        const targetVer = r0.find(r => r.kind === 'prepTasks' && r.id === cid).version;
        srcTask.disposition = 'merged';
        srcTask.reason = '后续合并指向新建项';
        srcTask.mergedInto = cid;
        const ch = diff(r0, d0);
        await fixture.as(userB, 'select public.desk_commit_v2($1,$2,$3)', [
          randomUUID(), JSON.stringify(ch),
          JSON.stringify({ type: 'manual', actions: [{ id: expectedConflictId, expected: ch[0].expected, action: 'merge', reason: srcTask.reason, targetExpected: targetVer }] }),
        ]);
      }

      const rowsBeforeUndo = await fixture.snapshot(userB);
      const up = (await fixture.as(userB, 'select public.desk_dot_undo_preview($1) as r', [pid])).rows[0].r;
      assert.equal(up.canUndo, false);
      assert.ok(up.conflicts.some(c => c.taskId === expectedConflictId), `expected conflict ID ${expectedConflictId} for ${unsafeCase}`);
      await assert.rejects(
        cmdRpc(userB, randomUUID(), { type: 'undo', proposalId: pid, expectedVersion: 2, reason: '不安全撤销' }),
        { code: '40001' },
      );
      assert.deepEqual(await fixture.snapshot(userB), rowsBeforeUndo);
      // Clean up incoming merge if needed for next iteration
      if (unsafeCase === 'incomingMerge') break;
    }

    // 4. Write pause gate: pausing Dot proposals blocks new Dot writes (55000), preserves existing receipt replay,
    // keeps Dot reads working, and does NOT block pure Study session/timer writes!
    await fixture.db.query('select desk_private.set_dot_proposal_writes($1,false)', [userB]);
    assert.equal((await readDot(userB, false)).dotWritesEnabled, false);
    await assert.rejects(
      cmdRpc(userB, randomUUID(), { type: 'reject', proposalId: propB, expectedVersion: 3, reason: '暂停期写入' }),
      { code: '55000', detail: 'DOT_PROPOSALS_PAUSED' },
    );
    // Replaying an already committed Dot operation_id still returns original receipt!
    assert.deepEqual(await cmdRpc(userB, applyOpId, { type: 'apply', proposalId: propB, expectedVersion: 1 }), appliedB);
    // Pure Study session write still succeeds while Dot proposals are paused!
    const studyRows = await fixture.snapshot(userB);
    const studyData = materialize(studyRows);
    studyData.sessions.push(record('paused-study-ok', 'school-0', 25, targetWeek));
    const studyOpId = randomUUID();
    await fixture.as(userB, 'select public.desk_commit_v2($1,$2,$3)', [
      studyOpId, JSON.stringify(diff(studyRows, studyData)), JSON.stringify({ type: 'business' }),
    ]);
    assert.ok(materialize(await fixture.snapshot(userB)).sessions.some(s => s.id === 'paused-study-ok'));
    // Cross-protocol operation_id reuse is rejected with exact protocol/request mismatch messages.
    const validReuseRows = await fixture.snapshot(userB);
    const validReuseData = materialize(validReuseRows);
    validReuseData.sessions.push(record('reuse-check-study', 'school-0', 15, targetWeek));
    await assert.rejects(
      fixture.as(userB, 'select public.desk_commit_v2($1,$2,$3)', [
        applyOpId, JSON.stringify(diff(validReuseRows, validReuseData)), JSON.stringify({ type: 'business' }),
      ]),
      { code: '22023', message: /Operation ID reused|different/i },
    );
    await assert.rejects(
      cmdRpc(userB, studyOpId, { type: 'reject', proposalId: propB, expectedVersion: 3, reason: '跨协议重用' }),
      { code: '22023', message: /Operation ID reused with a different request/ },
    );
    await assert.rejects(
      cmdRpc(userB, userBV1OpId, { type: 'reject', proposalId: propB, expectedVersion: 3, reason: '复用v1操作ID' }),
      { code: '22023', message: /Operation ID belongs to protocol v1/ },
    );
    // Legacy snapshot manifest missing frozen load/session fields is rejected without live backfill.
    const legacySnap = await readDot(userB, true);
    await fixture.db.query(
      "update desk_private.dot_snapshots set manifest = manifest - 'recordedSchool' - 'weekLoads' where id = $1",
      [legacySnap.snapshotId],
    );
    const legacyProposal = JSON.stringify(baseEnvelope(
      [{ action: 'edit', taskId: 'b-task-1', fields: { title: '旧快照降级检查' }, reason: '测试' }],
      { termId: term.id, targetWeek, snapshotId: legacySnap.snapshotId, proposalId: randomUUID() },
    ));
    await assert.rejects(
      fixture.as(userB, 'select public.desk_dot_preview($1) as r', [legacyProposal]),
      { code: '22023', detail: 'DOT_SNAPSHOT_SCOPE' },
    );
  } finally {
    await fixture.db.close();
  }
});

test('Phase 3 review regressions: PG-1 preview snapshotWeek/crossWeek, PG-2/PG-3 historical duplicate position apply/undo, PG-4b UUID normalization, P1-2 legacy pending and private text guard, and P3-2 risks parity', async () => {
  const migration = '20261212010000_dot_review_guard.sql';
  const fixture = await deskDatabase(migration);
  try {
    const { sundayAt, mondayMorning, currentWeek, targetWeek } = computeFutureFixtureWeeks();
    const { data, term } = academic();
    const legacyUpperUuid = 'DDDDDDDD-DDDD-4DDD-8DDD-DDDDDDDDDDDD';
    term.from = shiftDay(currentWeek, -35);
    term.through = shiftDay(currentWeek, 63);
    data.settings.timezone = 'Asia/Shanghai';
    data.plans = [currentWeek, targetWeek].map(wk => {
      const p = plan(data, 600);
      p.week = wk;
      p.budget = calculateBudget(wk, p.minutes, p.beforeExam, data.exams, data.settings);
      return p;
    });
    data.prepTasks = [
      // Historical duplicate position group: c1-done@1, c1-collide@1, c1-other@2 (Phase 1 legacy data)
      { id: 'c1-done', courseId: 'school-1', termId: term.id, week: targetWeek, title: '已完成历史任务', notes: '', done: true, position: 1 },
      { id: 'c1-collide', courseId: 'school-1', termId: term.id, week: targetWeek, title: '历史同位未完成任务', notes: '', done: false, position: 1 },
      { id: 'c1-other', courseId: 'school-1', termId: term.id, week: targetWeek, title: '同组无冲突兄弟任务', notes: '', done: false, position: 2 },
      // Tasks for PG-4b, P1-2, P3-2
      { id: 'merge-src', courseId: 'school-0', termId: term.id, week: targetWeek, title: '待合并来源', notes: '', done: false, position: 0 },
      { id: legacyUpperUuid, courseId: 'school-0', termId: term.id, week: targetWeek, title: '既有大写UUID任务', notes: '', done: false, position: 1 },
      { id: 'Task-Mixed-Case', courseId: 'school-0', termId: term.id, week: targetWeek, title: '非UUID混合大小写', notes: '', done: false, position: 2 },
      // Unaffected course over-budget task for P3-2
      { id: 's2-heavy', courseId: 'school-2', termId: term.id, week: targetWeek, title: '未受影响超预算课程任务', notes: '', done: false, position: 0 },
    ];

    await fixture.commit(userA, randomUUID(), diff([], data));
    await fixture.db.query('select desk_private.enable_rolling_prep($1)', [userA]);
    await fixture.db.query('select desk_private.set_dot_proposal_writes($1,true)', [userA]);

    // Populate estimateMinutes via v2 commit after Rolling Prep activation (leaving school-2 over budget for P3-2).
    const estMap = {
      'c1-collide': 40, 'c1-other': 40,
      'merge-src': 30, [legacyUpperUuid]: 30, 'Task-Mixed-Case': 30,
      's2-heavy': 2000,
    };
    const estRows = await fixture.snapshot(userA);
    const estData = materialize(estRows);
    for (const t of estData.prepTasks) {
      if (estMap[t.id]) t.estimateMinutes = estMap[t.id];
    }
    const estChanges = diff(estRows, estData);
    await fixture.as(userA, 'select public.desk_commit_v2($1,$2,$3)', [
      randomUUID(), JSON.stringify(estChanges),
      JSON.stringify({ type: 'manual', actions: estChanges.map(c => ({ id: c.id, expected: c.expected, action: 'edit' })) }),
    ]);

    // Set server time to Sunday 21:00+08:00 (currentWeek).
    await fixture.db.query('update desk_private.prep_coverage set last_accepted_at=$2 where user_id=$1', [userA, new Date(sundayAt).toISOString()]);

    const readDot = async (bind = true) =>
      (await fixture.as(userA, 'select public.desk_dot_read($1,$2,$3) as r', [term.id, targetWeek, bind])).rows[0].r;
    const previewRpc = async raw =>
      (await fixture.as(userA, 'select public.desk_dot_preview($1) as r', [raw])).rows[0].r;
    const cmdRpc = async (opId, cmd) =>
      (await fixture.as(userA, 'select public.desk_dot_command($1,$2) as r', [opId, JSON.stringify(cmd)])).rows[0].r;
    const detailRpc = async pid =>
      (await fixture.as(userA, 'select public.desk_dot_proposal($1) as r', [pid])).rows[0].r;
    const undoPreviewRpc = async pid =>
      (await fixture.as(userA, 'select public.desk_dot_undo_preview($1) as r', [pid])).rows[0].r;

    const sundayObs = await readDot(true);

    // PG-1 (same-week): snapshotWeek and crossWeek = false
    const sameWeekRaw = JSON.stringify(baseEnvelope([
      { action: 'edit', taskId: 'c1-collide', fields: { title: '同周预览' }, reason: 'PG-1同周检查' },
    ], { termId: term.id, targetWeek, snapshotId: sundayObs.snapshotId }));
    const sameWeekPreview = await previewRpc(sameWeekRaw);
    assert.equal(sameWeekPreview.ok, true);
    assert.equal(sameWeekPreview.snapshot.snapshotWeek, currentWeek);
    assert.equal(sameWeekPreview.snapshot.serverWeek, currentWeek);
    assert.equal(sameWeekPreview.snapshot.crossWeek, false);

    // Advance server time to Monday 08:00+08:00 (serverWeek = targetWeek).
    await fixture.db.query('update desk_private.prep_coverage set last_accepted_at=$2 where user_id=$1', [userA, new Date(mondayMorning).toISOString()]);

    // PG-1 (cross-week): snapshotWeek = 2026-12-28, serverWeek = 2027-01-04, crossWeek = true
    const crossWeekPreview = await previewRpc(sameWeekRaw);
    assert.equal(crossWeekPreview.ok, true);
    assert.equal(crossWeekPreview.snapshot.snapshotWeek, currentWeek);
    assert.equal(crossWeekPreview.snapshot.serverWeek, targetWeek);
    assert.equal(crossWeekPreview.snapshot.crossWeek, true);

    // PG-2: edit colliding task (c1-collide) in historical duplicate-position group passes preview/save/detail/apply/undo!
    const pg2Pid = randomUUID();
    const pg2Raw = JSON.stringify(baseEnvelope([
      { action: 'edit', taskId: 'c1-collide', fields: { title: '碰撞项编辑成功', notes: '仅编辑文本不改排序' }, reason: 'PG-2回归' },
    ], { proposalId: pg2Pid, termId: term.id, targetWeek, snapshotId: sundayObs.snapshotId }));
    const pg2Preview = await previewRpc(pg2Raw);
    assert.equal(pg2Preview.ok, true);
    const pg2Saved = await cmdRpc(randomUUID(), { type: 'save', proposalJson: pg2Raw, expectedEffects: pg2Preview.effects });
    assert.equal(pg2Saved.status, 'pending');
    const pg2Detail = await detailRpc(pg2Pid);
    assert.equal(pg2Detail.stale, false);
    const pg2Applied = await cmdRpc(randomUUID(), { type: 'apply', proposalId: pg2Pid, expectedVersion: 1 });
    assert.equal(pg2Applied.status, 'applied');
    assert.equal(materialize(await fixture.snapshot(userA)).prepTasks.find(t => t.id === 'c1-collide').title, '碰撞项编辑成功');
    const pg2UndoPrev = await undoPreviewRpc(pg2Pid);
    assert.equal(pg2UndoPrev.canUndo, true);
    assert.deepEqual(pg2UndoPrev.conflicts, []);
    const pg2Undone = await cmdRpc(randomUUID(), { type: 'undo', proposalId: pg2Pid, expectedVersion: 2, reason: 'PG-2安全撤销' });
    assert.equal(pg2Undone.status, 'undone');
    assert.equal(materialize(await fixture.snapshot(userA)).prepTasks.find(t => t.id === 'c1-collide').title, '历史同位未完成任务');

    // PG-1 (conflict ok:false): stale snapshot still reports non-null snapshotWeek and crossWeek.
    const staleConflictPreview = await previewRpc(pg2Raw);
    assert.equal(staleConflictPreview.ok, false);
    assert.equal(staleConflictPreview.snapshot.snapshotWeek, currentWeek);
    assert.equal(staleConflictPreview.snapshot.serverWeek, targetWeek);
    assert.equal(staleConflictPreview.snapshot.crossWeek, true);

    // Reorder on the colliding group must STILL be rejected (sort collision protection intact!).
    const mondayObs = await readDot(true);
    const badReorderRaw = JSON.stringify(baseEnvelope([
      { action: 'reorder', courseId: 'school-1', week: targetWeek, taskIds: ['c1-other', 'c1-collide'], reason: '尝试对碰撞组重排' },
    ], { termId: term.id, targetWeek, snapshotId: mondayObs.snapshotId }));
    await assert.rejects(previewRpc(badReorderRaw), { code: '22023', message: /c1-collide/ });

    // PG-3: edit non-colliding sibling (c1-other) in colliding group passes apply AND undo_preview/undo!
    const pg3Pid = randomUUID();
    const pg3Raw = JSON.stringify(baseEnvelope([
      { action: 'edit', taskId: 'c1-other', fields: { title: '兄弟项编辑成功' }, reason: 'PG-3回归' },
    ], { proposalId: pg3Pid, termId: term.id, targetWeek, snapshotId: mondayObs.snapshotId }));
    const pg3Preview = await previewRpc(pg3Raw);
    assert.equal(pg3Preview.ok, true);
    await cmdRpc(randomUUID(), { type: 'save', proposalJson: pg3Raw, expectedEffects: pg3Preview.effects });
    const pg3Applied = await cmdRpc(randomUUID(), { type: 'apply', proposalId: pg3Pid, expectedVersion: 1 });
    assert.equal(pg3Applied.status, 'applied');
    const pg3UndoPrev = await undoPreviewRpc(pg3Pid);
    assert.equal(pg3UndoPrev.canUndo, true);
    assert.deepEqual(pg3UndoPrev.conflicts, []);
    const pg3Undone = await cmdRpc(randomUUID(), { type: 'undo', proposalId: pg3Pid, expectedVersion: 2, reason: 'PG-3安全撤销' });
    assert.equal(pg3Undone.status, 'undone');
    assert.equal(materialize(await fixture.snapshot(userA)).prepTasks.find(t => t.id === 'c1-other').title, '同组无冲突兄弟任务');

    // PG-4b + legacy uppercase UUID + non-UUID mixed-case + P3-2 SQL-vs-TS risks parity + P1-2 raw DB URL preservation
    const originalRows = await fixture.snapshot(userA);
    const withMinutes = materialize(originalRows);
    withMinutes.sessions.push(record('today','school-0',20,targetWeek),record('future','school-0',45,shiftDay(targetWeek,1)));
    await fixture.commit(userA,randomUUID(),diff(originalRows,withMinutes));
    const freshObs = await readDot(true);
    const upperNewId = randomUUID().toUpperCase();
    const lowerNewId = upperNewId.toLowerCase();
    const urlNotes = '复习讲义见 https://example.test/calc-notes-ch3 含原链接';
    const pg4Pid = randomUUID();
    const pg4Raw = JSON.stringify(baseEnvelope([
      { action: 'create', taskId: upperNewId, courseId: 'school-0', week: targetWeek, title: '大写UUID新建目标', notes: urlNotes, estimateMinutes: 30, reason: 'PG-4b新建' },
      { action: 'merge', taskId: 'merge-src', targetTaskId: upperNewId, reason: 'PG-4b合并到大写UUID' },
      { action: 'edit', taskId: legacyUpperUuid, fields: { title: '既有大写UUID已编辑' }, reason: '既有大写UUID兼容' },
      { action: 'edit', taskId: 'Task-Mixed-Case', fields: { notes: urlNotes }, reason: '保留非UUID大小写与原URL' },
    ], { proposalId: pg4Pid, termId: term.id, targetWeek, snapshotId: freshObs.snapshotId }));

    // Mixed-case self-merge rejected in SQL parser too.
    await assert.rejects(previewRpc(JSON.stringify(baseEnvelope([
      { action: 'merge', taskId: upperNewId, targetTaskId: lowerNewId, reason: '自合并拒绝' },
    ], { termId: term.id, targetWeek, snapshotId: freshObs.snapshotId }))), { code: '22023' });

    const pg4Preview = await previewRpc(pg4Raw);
    assert.equal(pg4Preview.ok, true);
    // P3-2 parity: TS simulation and SQL preview produce identical risks (school-2 is unaffected so excluded).
    const parsedPg4 = validateProposalEnvelope(pg4Raw);
    assert.equal(parsedPg4.ok, true);
    const tsSimPg4 = simulateDotProposal(parsedPg4.proposal, materialize(freshObs.rows), {
      snapshotId: freshObs.snapshotId, termId: freshObs.termId, targetWeek: freshObs.targetWeek,
      currentWeek: freshObs.week, timezone: freshObs.timezone, asOfMs: Date.parse(freshObs.serverNow),
    });
    assert.equal(tsSimPg4.ok, true);
    assert.deepEqual(pg4Preview.preview.risks, tsSimPg4.preview.risks);
    assert.equal(pg4Preview.preview.risks.some(r => r.includes('课程 school-2')), false);

    // Before upgrade, the server accepted hidden writes into pending proposals.
    const createdPreviewEffect = pg4Preview.effects.tasks.find(t => t.id === lowerNewId);
    assert.ok(createdPreviewEffect);
    assert.equal(createdPreviewEffect.after.notes, '复习讲义见 [链接或凭据已省略] 含原链接');

    await cmdRpc(randomUUID(), { type: 'save', proposalJson: pg4Raw, expectedEffects: pg4Preview.effects });
    const pg4Detail = await detailRpc(pg4Pid);
    assert.equal(needsPrivateReview(pg4Detail.request, pg4Detail.preview), true);
    assert.equal(pg4Detail.effects.tasks.find(t => t.id === lowerNewId).after.notes, '复习讲义见 [链接或凭据已省略] 含原链接');
    assert.equal(pg4Detail.liveRecordedSchoolMinutes[targetWeek],20);
    const beforeGuard = await fixture.snapshot(userA);
    await fixture.db.exec(await (await import('node:fs/promises')).readFile('supabase/migrations/'+migration,'utf8'));
    // Exercise the intermediate deployment too: the first trigger protected
    // titles and notes but did not guard reasons on pre-existing pending rows.
    const archive = {action:'archive',taskId:'merge-src',reason:urlNotes};
    const legacyReason = {...JSON.parse(pg4Raw), proposalId:randomUUID(), operations:[archive]};
    await cmdRpc(randomUUID(),{type:'save',proposalJson:JSON.stringify(legacyReason)});
    const legacyDetail = await detailRpc(legacyReason.proposalId);
    assert.equal(needsPrivateReview(legacyDetail.request,legacyDetail.preview),true);
    await fixture.db.exec(await (await import('node:fs/promises')).readFile(
      'supabase/migrations/20261212020000_dot_review_reasons.sql','utf8'));
    const blocked = {code:'22023',detail:'DOT_PRIVATE_REVIEW_REQUIRED'};
    await assert.rejects(cmdRpc(randomUUID(), {type:'apply',proposalId:legacyReason.proposalId,expectedVersion:1}),blocked);
    assert.equal((await detailRpc(legacyReason.proposalId)).status,'pending');
    await cmdRpc(randomUUID(),{type:'reject',proposalId:legacyReason.proposalId,expectedVersion:1,reason:'重新规划'});
    await assert.rejects(cmdRpc(randomUUID(), {type:'save',proposalJson:JSON.stringify({
      ...legacyReason, proposalId:randomUUID(), summary:urlNotes, operations:[{...archive,reason:'归档'}],
    })}),blocked);
    await assert.rejects(cmdRpc(randomUUID(), {type:'apply',proposalId:pg4Pid,expectedVersion:1}),blocked);
    assert.deepEqual(await fixture.snapshot(userA),beforeGuard);
    assert.equal((await detailRpc(pg4Pid)).status,'pending');
    await cmdRpc(randomUUID(),{type:'reject',proposalId:pg4Pid,expectedVersion:1,reason:'无法核对'});
    for (const op of [archive, {...archive,reason:'[链接或凭据已省略]'},
      {action:'merge',taskId:'merge-src',targetTaskId:'Task-Mixed-Case',reason:urlNotes},
      {...JSON.parse(pg4Raw).operations[2],reason:urlNotes},
      JSON.parse(pg4Raw).operations[0], JSON.parse(pg4Raw).operations[3],
      {action:'edit',taskId:'Task-Mixed-Case',fields:{title:'[链接或凭据已省略]'},reason:'占位符'}]) {
      const proposalJson = JSON.stringify({...JSON.parse(pg4Raw),proposalId:randomUUID(),operations:[op]});
      await assert.rejects(cmdRpc(randomUUID(),{type:'save',proposalJson}),blocked);
    }
    const safe = JSON.parse(pg4Raw.replaceAll(urlNotes,'可见备注'));
    safe.proposalId = randomUUID();
    await cmdRpc(randomUUID(),{type:'save',proposalJson:JSON.stringify(safe)});
    const pg4Applied = await cmdRpc(randomUUID(), {type:'apply',proposalId:safe.proposalId,expectedVersion:1});
    assert.equal(pg4Applied.status, 'applied');
    const postApplyTasks = materialize(await fixture.snapshot(userA)).prepTasks;
    assert.equal(postApplyTasks.find(t => t.id === lowerNewId).notes, '可见备注');
    assert.equal(postApplyTasks.find(t => t.id === 'merge-src').mergedInto, lowerNewId);
    assert.equal(postApplyTasks.find(t => t.id === legacyUpperUuid).title, '既有大写UUID已编辑');
    assert.equal(postApplyTasks.find(t => t.id === 'Task-Mixed-Case').notes, '可见备注');

    // Undo PG-4b cleanly restores legacyUpperUuid, Task-Mixed-Case, merge-src, and voids lowerNewId.
    const pg4UndoPrev = await undoPreviewRpc(safe.proposalId);
    assert.equal(pg4UndoPrev.canUndo, true);
    const pg4Undone = await cmdRpc(randomUUID(), { type: 'undo', proposalId: safe.proposalId, expectedVersion: 2, reason: 'PG-4b安全撤销' });
    assert.equal(pg4Undone.status, 'undone');
    const postUndoTasks = materialize(await fixture.snapshot(userA)).prepTasks;
    assert.equal(postUndoTasks.find(t => t.id === lowerNewId).disposition, 'voided');
    assert.equal(postUndoTasks.find(t => t.id === legacyUpperUuid).title, '既有大写UUID任务');
    assert.equal(postUndoTasks.find(t => t.id === 'merge-src').disposition, 'active');
  } finally {
    await fixture.db.close();
  }
});

test('review requires a matching visible summary, ordered actions, reasons and written fields', () => {
  const hidden = '[链接或凭据已省略]';
  const check = (op, item = {}, summary = '摘要') => needsPrivateReview(
    {summary,operations:[{reason:'原因',...op}]},
    {summary,items:[{index:0,action:op.action,reason:'原因',before:[{}],after:[{}],...item}]},
  );
  const estimate = {action:'edit',fields:{estimateMinutes:20}};
  assert.equal(check(estimate,{before:[{notes:hidden}],after:[{notes:hidden}]}),false);
  assert.equal(check(estimate,{index:1}),true);
  assert.equal(check(estimate,{action:'create'}),true);
  assert.equal(check(estimate,{},hidden),true);
  assert.equal(check(estimate,{reason:'不同'}),true);
  assert.equal(check(estimate,{reason:hidden}),true);
  for (const key of ['notes','title']) {
    const fields = {[key]:hidden};
    assert.equal(check({action:'edit',fields:{[key]:'新值'}},{before:[fields],after:[{[key]:'新值'}]}),true);
    assert.equal(check({action:'edit',fields},{after:[fields]}),true);
    const task = {title:'标题',notes:'备注'};
    const obscured = {...task,...fields};
    assert.equal(check({action:'create',...obscured},{before:[],after:[obscured]}),true);
    assert.equal(check({action:'create',...task},{before:[],after:[task]}),false);
  }
  assert.equal(check({action:'create',title:'标题'},{before:[],after:[{title:'标题',notes:''}]}),false);
  for (const action of ['archive','merge']) {
    assert.equal(check({action,reason:hidden},{reason:hidden,after:[{reason:hidden}]}),true);
    assert.equal(check({action},{after:[{reason:hidden}]}),true);
    assert.equal(check({action},{after:[{reason:'原因'}]}),false);
  }
});
