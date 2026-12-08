import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backlogTasks, historyForWeek, initialPlanningWeek, organizedPositions, planningWeekAt } from '../src/features/prep/rolling.ts';

const scope = { termId: 'term', courseId: 'course' };
const task = (id, overrides = {}) => ({
  id, ...scope, title: id, notes: '', position: 0, week: '2026-12-28', done: false, ...overrides,
});
const sunday = Date.parse('2027-01-03T21:30:00+08:00');
const monday = Date.parse('2027-01-04T00:00:00+08:00');
const week = initialPlanningWeek(sunday, 'Asia/Shanghai');

test('Sunday remains in the old civil week, including year boundary and missed weeks', () => {
  assert.equal(week.week, '2026-12-28');
  assert.equal(week.end, monday);
  assert.equal(planningWeekAt(week, monday - 1, []).week, '2026-12-28');
  const changed = planningWeekAt(week, monday, [{ effectiveAt: monday, timezone: 'America/New_York' }]);
  assert.equal(changed.week, '2027-01-04');
  assert.equal(changed.start, monday);
  assert.equal(changed.end, Date.parse('2027-01-11T00:00:00-05:00'));
  assert.equal(planningWeekAt(changed, Date.parse('2027-02-03T00:00:00Z'), []).week, '2027-02-01');
  const dst = initialPlanningWeek(Date.parse('2027-03-13T20:00:00-05:00'), 'America/New_York');
  assert.equal(dst.end - dst.start, 167 * 60 * 60 * 1000);
});

test('the backlog is current civil week scoped, with terminal and cross-term tasks excluded', () => {
  const tasks = [task('current'), task('older', { week: '2026-11-23' }), task('other-term', { termId: 'next' }),
    task('done', { done: true }), task('archived', { disposition: 'archived' }),
    task('merged', { disposition: 'merged' }), task('voided', { disposition: 'voided' })];
  assert.deepEqual(backlogTasks(tasks, scope, week.week).map(item => item.id), ['older']);
  assert.deepEqual(backlogTasks(tasks, scope, '2027-02-01').map(item => item.id), ['older', 'current']);
});

test('Sunday move-out retains 3/5, Monday completion cannot rewrite that week', () => {
  const baseline = Array.from({ length: 5 }, (_, index) => task('task-' + index, { done: index < 3 }));
  const moved = baseline.slice(3).map((before, index) => ({
    seq: 2, itemIndex: index, acceptedAt: sunday, before,
    after: { ...before, originalWeek: before.week, week: '2027-01-04' },
  }));
  const completed = { seq: 3, itemIndex: 0, acceptedAt: monday, before: moved[0].after,
    after: { ...moved[0].after, done: true } };
  const coverage = { startedAt: week.start, baseline };
  for (const instant of [sunday, monday, monday + 12345]) {
    const summary = historyForWeek(scope, week, instant, coverage, [...moved, completed]);
    assert.deepEqual(summary.stats.execution, { total: 5, done: 3, moved: 2, archived: 0, merged: 0, open: 0 });
    assert.equal(summary.coverage, 'full');
  }
  assert.equal(historyForWeek(scope, week, monday, { ...coverage, startedAt: monday }, []).coverage, 'unknown');
  assert.equal(historyForWeek(scope, week, monday, { ...coverage, startedAt: sunday }, []).coverage, 'partial');
});

test('voiding applies from its event and never changes a closed prior week', () => {
  const baseline = [task('archive'), task('merge'), task('void'), task('target')];
  const events = [
    { seq: 2, itemIndex: 0, acceptedAt: sunday, before: baseline[0], after: { ...baseline[0], disposition: 'archived' } },
    { seq: 2, itemIndex: 1, acceptedAt: sunday, before: baseline[1], after: { ...baseline[1], disposition: 'merged' } },
    { seq: 3, itemIndex: 0, acceptedAt: monday, before: baseline[2], after: { ...baseline[2], disposition: 'voided' } },
  ];
  const coverage = { startedAt: week.start, baseline };
  const previous = historyForWeek(scope, week, monday + 10, coverage, events).stats;
  assert.deepEqual(previous.route, { total: 4, done: 0, archived: 1, merged: 1 });
  assert.deepEqual(previous.execution, { total: 4, done: 0, moved: 0, archived: 1, merged: 1, open: 2 });
  const next = historyForWeek(scope, planningWeekAt(week, monday, []), monday + 10, coverage, events).stats;
  assert.deepEqual(next.route, { total: 3, done: 0, archived: 1, merged: 1 });
});

test('manual organization skips completed positions and ignores terminal positions', () => {
  assert.deepEqual(organizedPositions([
    task('b', { position: 0 }), task('a', { position: 0 }), task('done', { position: 1, done: true }),
    task('merged', { position: 2, disposition: 'merged' }),
  ]), [{ id: 'a', position: 0 }, { id: 'b', position: 2 }]);
});

test('v2 outbox preview checks account and semantics and only extends a matching ordered queue', async () => {
  const { outboxRequests, restoreSequence, timerIndependentOf } = await import('../src/features/desk/outbox.ts');
  const { randomUUID } = await import('node:crypto');
  const user = randomUUID();
  const task = { kind: 'prepTasks', id: 'task-1', payload: { id: 'task-1' }, expected: 4, deleted: false, ordinal: 0 };
  const prep = { id: randomUUID(), changes: [task], command: { type: 'manual', actions: [{ id: task.id, expected: 4, action: 'edit' }] } };
  const timer = { id: randomUUID(), changes: [
    { ...task, kind: 'timer', id: 'current', payload: null },
    { ...task, kind: 'sessions', id: 'session-1', expected: null, payload: { id: 'session-1' } },
  ], command: { type: 'timerFinish', selections: [{ id: 'task-2', expected: 4 }] } };
  const file = { format: 'hikari-desk-outbox', version: 2, accountId: user,
    cache: { pending: [] }, commands: { pending: [prep, timer] } };
  assert.deepEqual(outboxRequests(file, user).commands, [prep, timer]);
  assert.throws(() => outboxRequests(file, randomUUID()), /其他账号/);
  assert.throws(() => outboxRequests({ ...file, accountId: undefined }, user), /未标记账号/);
  assert.throws(() => outboxRequests({ ...file, commands: { pending: [prep, prep] } }, user), /重复/);
  assert.throws(() => outboxRequests({ ...file, commands: { pending: [{ ...prep,
    command: { type: 'manual', actions: [{ id: task.id, expected: 3, action: 'edit' }] },
  }] } }, user), /无法安全恢复/);
  assert.deepEqual(restoreSequence([prep], [prep, timer]), [prep, timer]);
  assert.deepEqual(restoreSequence([prep, timer], [prep]), [prep, timer]);
  assert.throws(() => restoreSequence([timer], [prep, timer]), /顺序/);
  assert.equal(timerIndependentOf([prep], timer), true);
  timer.command.selections[0].id = task.id;
  assert.equal(timerIndependentOf([prep], timer), false);
  timer.command.selections[0].id = 'task-2';
  prep.command.actions[0].members = { 'task-2': 8 };
  assert.equal(timerIndependentOf([prep], timer), false);
});
