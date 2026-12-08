import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { academic, plan, record } from './fixtures/academic.mjs';
import { calculateBudget } from '../src/features/study/planning.ts';
import {
  DOT_PROPOSAL_MAX_BYTES,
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
});
