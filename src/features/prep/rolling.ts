import { localClock, monday, shiftDay, startOfDay } from '../study/time.ts';
import {
  prepDisposition, prepOriginalWeek, prepOriginBasis, prepTaskIsActionable,
  type PrepTask,
} from './model.ts';

type Scope = Pick<PrepTask, 'termId' | 'courseId'>;
type TaskState = Pick<PrepTask, 'id' | 'termId' | 'courseId' | 'week' | 'originalWeek' | 'originBasis' | 'done' | 'disposition'>;
const inScope = (task: Scope, scope: Scope) => task.termId === scope.termId && task.courseId === scope.courseId;

export function backlogTasks(tasks: readonly PrepTask[], scope: Scope, currentWeek: string) {
  return tasks.filter(task => inScope(task, scope) && prepTaskIsActionable(task) && task.week < currentWeek)
    .sort((a, b) => a.week.localeCompare(b.week) || a.position - b.position || a.id.localeCompare(b.id));
}

export function organizedPositions(tasks: readonly PrepTask[]) {
  const reserved = new Set(tasks.filter(task => prepDisposition(task) === 'active' && task.done).map(task => task.position));
  const actionable = tasks.filter(prepTaskIsActionable)
    .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  let position = 0;
  return actionable.map(task => {
    while (reserved.has(position)) position++;
    return { id: task.id, position: position++ };
  });
}

export interface PlanningWeek {
  week: string;
  timezone: string;
  start: number;
  end: number;
}

export interface TimezoneChange {
  effectiveAt: number;
  timezone: string;
}

export function initialPlanningWeek(instant: number, timezone: string): PlanningWeek {
  const week = monday(localClock(instant, timezone).day);
  return { week, timezone, start: startOfDay(week, timezone), end: startOfDay(shiftDay(week, 7), timezone) };
}

// Supply timezone changes in ledger order. The last change at a boundary takes effect.
export function planningWeekAt(initial: PlanningWeek, instant: number, changes: readonly TimezoneChange[]) {
  const effective = new Map(changes.map(change => [change.effectiveAt, change.timezone]));
  let current = initial;
  while (current.end <= instant) {
    const timezone = effective.get(current.end) ?? current.timezone;
    const week = shiftDay(current.week, 7);
    current = { week, timezone, start: current.end, end: startOfDay(shiftDay(week, 7), timezone) };
  }
  return current;
}

export interface PrepHistoryEvent {
  seq: number;
  itemIndex: number;
  acceptedAt: number;
  before: TaskState | null;
  after: TaskState;
}

export interface PrepCoverage {
  startedAt: number;
  baseline: readonly TaskState[];
}

type ExecutionState = 'done' | 'moved' | 'archived' | 'merged' | 'open';

export function historyForWeek(
  scope: Scope,
  week: PlanningWeek,
  serverNow: number,
  coverage: PrepCoverage | null,
  events: readonly PrepHistoryEvent[],
) {
  const completeWindow = serverNow >= week.end;
  const cutoff = Math.min(serverNow, week.end);
  if (!coverage || (completeWindow ? coverage.startedAt >= cutoff : coverage.startedAt > cutoff)) {
    return { coverage: 'unknown', stats: null } as const;
  }
  const covered = coverage.startedAt <= week.start ? 'full' : 'partial';
  const states = new Map(coverage.baseline.filter(task => inScope(task, scope)).map(task => [task.id, task]));
  const executed = new Map<string, ExecutionState>();
  const inExecutionWeek = (task: TaskState) => task.week === week.week && prepDisposition(task) === 'active';
  const seedExecution = () => {
    for (const task of states.values()) {
      if (inExecutionWeek(task)) executed.set(task.id, task.done ? 'done' : 'open');
    }
  };
  const accepted = events.filter(event =>
    event.acceptedAt >= coverage.startedAt && (completeWindow ? event.acceptedAt < cutoff : event.acceptedAt <= cutoff))
    .sort((a, b) => a.seq - b.seq || a.itemIndex - b.itemIndex);
  let started = false;
  for (const event of accepted) {
    if (!started && event.acceptedAt >= week.start) {
      seedExecution();
      started = true;
    }
    const { after, before } = event;
    if (!inScope(after, scope)) continue;
    states.set(after.id, after);
    if (!started) continue;
    const disposition = prepDisposition(after);
    if (disposition === 'voided') executed.delete(after.id);
    else if (inExecutionWeek(after)) executed.set(after.id, after.done ? 'done' : 'open');
    else if (before && inExecutionWeek(before)) {
      if (disposition === 'archived' || disposition === 'merged') executed.set(after.id, disposition);
      else executed.set(after.id, before.done ? 'done' : 'moved');
    }
  }
  if (!started) seedExecution();
  const executionCounts = (ids: string[]) => {
    const counts = { total: ids.length, done: 0, moved: 0, archived: 0, merged: 0, open: 0 };
    for (const id of ids) counts[executed.get(id)!]++;
    return counts;
  };
  const existing = [...states.values()].filter(task => prepDisposition(task) !== 'voided');
  const original = existing.filter(task => prepOriginalWeek(task) === week.week);
  return {
    coverage: covered,
    stats: {
      original: {
        total: original.length,
        done: original.filter(task => task.done).length,
        observed: original.filter(task => prepOriginBasis(task) === 'observed').length,
      },
      execution: executionCounts([...executed.keys()]),
      scheduledBacklog: executionCounts([...executed.keys()].filter(id => prepOriginalWeek(states.get(id)!) < week.week)),
      route: {
        total: existing.length,
        done: existing.filter(task => task.done).length,
        archived: existing.filter(task => prepDisposition(task) === 'archived').length,
        merged: existing.filter(task => prepDisposition(task) === 'merged').length,
      },
    },
  } as const;
}
