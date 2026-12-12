import { inputsOf } from '../academic/model.ts';
import { scheduleOf, stageAt, weeklyAllocation } from '../academic/allocation.ts';
import { reviewOf, targetAt } from '../academic/review.ts';
import { materialize, type Entity } from '../desk/entities.ts';
import { prepDisposition, prepOriginBasis, prepOriginalWeek, prepTaskIsActionable } from '../prep/model.ts';
import { phaseAt } from '../study/planning.ts';
import { remainingAvailable, summarize, targetsOf, weekSessions } from '../study/statistics.ts';
import { localClock, monday, shiftDay, startOfDay } from '../study/time.ts';
import type { VerifiedRead } from '../desk/repository.ts';

export interface Binding {
  snapshotId: string; termId: string; targetWeek: string; observedAt: string; expiresAt: string;
}
interface ExecutionWeek {
  week: string; coverage: 'unknown' | 'partial' | 'full';
  courses: { courseId: string; total: number; done: number; moved: number; archived: number; merged: number }[] | null;
}
export interface Observation {
  dotWritesEnabled?: boolean; protocol: 2; serverNow: string; timezone: string; week: string; start: string; end: string;
  startedAt: string; initialWeek: string; upper: number; targetWeek: string; windowStart: string;
  termId: string | null; snapshotId: string | null; expiresAt: string | null;
  rows: Entity[]; versions: unknown[];
  materials: { id: string; name: string; kind: string; courseId: string }[];
  historyStats: ExecutionWeek[]; historySummary: { week: string; action: string; count: number }[];
}

// Keep the URL boundaries and token formats in sync with desk_private.dot_redact.
// Start schemes at token boundaries so long plain notes are scanned once.
export const DOT_REDACTION = '[链接或凭据已省略]';
export const snapshotText = (text: string) => text.replace(
  /(?:(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/|(?<![a-z0-9_])www[.])[^\s<>"'’”，。；）]+|(?<![a-z0-9_])(?:Bearer\s+[a-z0-9._~+/-]+=*|eyJ[a-z0-9_-]+[.][a-z0-9_-]+[.][a-z0-9_-]+|(?:sb_(?:secret|publishable)_|sk-|gh[pousr]_|github_pat_)[a-z0-9_-]+)/gi,
  DOT_REDACTION,
);

// Mirror desk_private.dot_redact(jsonb) key preservation rules so client and server diff comparisons match.
const dotRedactSkipKeys = new Set([
  'id', 'subjectId', 'courseId', 'termId', 'sessionId', 'examId', 'currentTerm', 'otherId',
  'school', 'archived', 'mergedInto',
]);

export function redactDotValue<T>(value: T): T {
  if (typeof value === 'string') return snapshotText(value) as T;
  if (Array.isArray(value)) return value.map(item => redactDotValue(item)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'fingerprint') out[k] = '';
      else if (dotRedactSkipKeys.has(k)) out[k] = v;
      else out[k] = redactDotValue(v);
    }
    return out as T;
  }
  return value;
}

export function dotSnapshot(read: VerifiedRead, selectedTerm: string | null, selectedWeek: string | null,
  fallbackAt = Date.now()) {
  const observation = read.state === 'verified' ? read.observation as Observation : null;
  const data = observation ? materialize(observation.rows) : read.state === 'verified' ? null : read.projection;
  if (!data) return null;
  const at = observation ? Date.parse(observation.serverNow) : fallbackAt;
  const timezone = observation?.timezone ?? data.settings.timezone;
  const clock = localClock(at, timezone);
  const currentWeek = observation?.week ?? monday(clock.day);
  const targetWeek = observation?.targetWeek ?? selectedWeek ?? shiftDay(currentWeek, 7);
  const termId = observation ? observation.termId : selectedTerm ||
    data.academic.currentTerm || data.academic.terms.find(term => !term.archived)?.id || null;
  const term = data.academic.terms.find(item => item.id === termId);
  const inputs = inputsOf(data);
  const missing: { path: string; reason: string }[] = [];
  const mark = (path: string, reason: string) => missing.push({ path, reason });
  if (!observation) mark('sync.confirmedAt', 'notVerified');
  if (!term) mark('academic.term', 'notRecorded');
  const weekKeys = [...new Set([...Array.from({ length: 8 }, (_, i) => shiftDay(currentWeek, (i - 6) * 7)), targetWeek])].sort();
  const weeks = weekKeys.map(week => {
    const end = shiftDay(week, 6);
    const day = week > currentWeek ? week : end < clock.day ? end : clock.day;
    const weekClock = { day, minute: day === clock.day ? clock.minute : 1439 };
    const plan = data.plans.find(item => item.week === week);
    if (!plan) mark(`study.weeks.${week}.budget`, 'noSavedPlan');
    const sessions = weekSessions(data, week).filter(item => item.day <= clock.day);
    const stats = summarize(data, sessions);
    const target = term ? targetAt(data, term, week === currentWeek ? at : startOfDay(day, timezone),
      week < currentWeek) : {};
    const allocation = term && weeklyAllocation(data, term, week, { ...weekClock, day: day > clock.day ? clock.day : day }, target);
    if (!stats.total) mark(`study.weeks.${week}.subjects.actualShare`, 'noRecordedMinutes');
    return {
      week, phase: phaseAt(data.exams, weekClock, data.settings).phase,
      available: plan?.budget.available ?? null, reserve: plan?.budget.reserve ?? null,
      allocatable: plan?.budget.allocatable ?? null, targets: plan ? targetsOf(plan) : null, actual: stats.actual,
      remainingAvailable: plan ? remainingAvailable(plan, sessions, clock) : null,
      schoolRemaining: allocation ? allocation.remaining : null,
      subjects: data.subjects.map(subject => {
        const minutes = stats.subjects.find(item => item.id === subject.id)?.minutes ?? 0;
        return { subjectId: subject.id, minutes, actualShare: stats.total ? minutes / stats.total : null,
          targetWeight: target[subject.id] ?? null, targetDifference: allocation ? allocation.differences[subject.id] ?? null : null };
      }),
    };
  });
  const subjectName = (id: string) => snapshotText(data.subjects.find(subject => subject.id === id)?.name ?? id);
  const target = term ? targetAt(data, term, at) : {};
  const courses = (term?.courses ?? []).map(course => ({
    subjectId: course.subjectId, label: subjectName(course.subjectId), targetWeight: target[course.subjectId] ?? null,
    goal: course.goal, coverageGoal: course.coverageGoal,
  }));
  const results = data.academic.results.filter(result =>
    result.termId === termId && result.day <= clock.day && result.at <= at).map(result => ({
    id: result.id, subjectId: result.subjectId, sessionId: result.sessionId || null, day: result.day,
    at: new Date(result.at).toISOString(), activity: snapshotText(result.activity), metric: result.metric,
    scope: snapshotText(result.scope) || null, condition: result.condition, attempt: result.attempt,
    value: result.value, total: result.total, prompted: result.prompted, difficulty: result.difficulty || null,
    note: snapshotText(result.note), independent: result.condition === 'independent' && result.value !== null &&
      (result.metric === 'score' || result.metric === 'coverage' || result.metric === 'independent'),
  }));
  if (!results.length) mark('academic.results', 'notRecorded');
  for (const course of courses) {
    if (!results.some(result => result.subjectId === course.subjectId && result.independent)) {
      mark(`academic.courses.${course.subjectId}.independentEvidence`, 'notRecorded');
    }
  }
  const exams = term ? scheduleOf(inputs, term).map(exam => ({
    id: exam.id, subjectId: exam.subjectId, title: snapshotText(exam.title), day: exam.day || null,
    time: exam.time || null, certainty: exam.certainty, status: exam.status, kind: exam.kind,
    prepare: snapshotText(exam.prepare), required: exam.required,
  })) : [];
  for (const exam of exams) if (!exam.day || exam.certainty === 'unknown') mark(`academic.schedule.${exam.id}.day`, 'notRecorded');
  const tasks = (data.prepTasks ?? []).filter(task => task.termId === termId).map(task => ({
    id: task.id, courseId: task.courseId, termId: task.termId, title: snapshotText(task.title),
    notes: snapshotText(task.notes), originalWeek: prepOriginalWeek(task), originBasis: prepOriginBasis(task),
    week: task.week, position: task.position, done: task.done, disposition: prepDisposition(task),
    reason: task.reason ? snapshotText(task.reason) : null, mergedInto: task.mergedInto ?? null,
    estimateMinutes: task.estimateMinutes ?? null, sourceKey: task.sourceKey ? snapshotText(task.sourceKey) : null,
  })).sort((a, b) => a.week.localeCompare(b.week) || a.position - b.position || a.id.localeCompare(b.id));
  for (const task of tasks) if (task.estimateMinutes === null) mark(`prep.tasks.${task.id}.estimateMinutes`, 'notRecorded');
  mark('prep.knowledgeDependencies', 'notRecorded');
  mark('academic.examFrequency', 'notRecorded');
  const history = observation?.historyStats ?? null;
  if (!history || history.some(item => item.coverage !== 'full')) mark('prep.execution', 'partialHistory');
  const active = tasks.filter(prepTaskIsActionable);
  const sunday = !!observation && clock.day === shiftDay(currentWeek, 6) && clock.minute >= 21 * 60;
  const materials = observation?.materials ?? (data.prepMaterials ?? []).filter(item => item.termId === termId);
  const confirmedAt = observation ? new Date(at).toISOString() : null;
  return {
    schemaVersion: 1 as const, generatedAt: confirmedAt, timezone, currentWeek, targetWeek, termId,
    weekBoundary: observation ? { start: new Date(observation.start).toISOString(), end: new Date(observation.end).toISOString() } : null,
    sync: { state: read.state, confirmedAt, pendingCount: read.pendingCount },
    revision: { snapshotId: observation?.snapshotId ?? null, protocol: observation?.protocol ?? null, observedAt: confirmedAt,
      expiresAt: observation?.expiresAt ? new Date(observation.expiresAt).toISOString() : null },
    study: { weeks },
    academic: {
      term: term ? { id: term.id, name: snapshotText(term.name), from: term.from, through: term.through, archived: term.archived } : null,
      stage: term ? stageAt(inputs, term, clock).stage : null, courses, schedule: exams, results,
      courseLabels: Object.fromEntries(data.subjects.filter(subject => subject.track === 'school')
        .map(subject => [subject.id, subjectName(subject.id)])),
      reviews: data.reviews.filter(review => weekKeys.includes(review.week)).map(review =>
        Object.fromEntries(Object.entries(review).map(([key, value]) => [key, snapshotText(value)]))),
      feedback: term ? weekKeys.filter(week => week <= currentWeek).flatMap(week =>
        reviewOf(data, term, week, at).courses.map(item => ({ week, subjectId: item.course.subjectId, feedback: item.feedback }))) : [],
    },
    prep: {
      tasks, currentTaskIds: tasks.filter(task => task.week === currentWeek && task.disposition === 'active').map(task => task.id),
      scheduledBacklogIds: tasks.filter(task => task.disposition === 'active' && task.week === currentWeek &&
        task.originalWeek < currentWeek).map(task => task.id),
      backlogIds: active.filter(task => task.week < currentWeek).map(task => task.id),
      futureTaskIds: active.filter(task => task.week > currentWeek).map(task => task.id),
      sundayCandidateIds: sunday ? active.filter(task => task.week === currentWeek).map(task => task.id) : [],
      sundayPlanningWindow: observation ? sunday : null,
      coverage: observation ? { startedAt: new Date(observation.startedAt).toISOString(), initialWeek: observation.initialWeek } : null,
      execution: history, adjustments: observation?.historySummary ?? null, historyUpper: observation?.upper ?? null,
      materials: materials.map(item => ({ id: item.id, courseId: item.courseId, name: snapshotText(item.name),
        kind: item.kind, href: '/desk/academic/prep/?' + new URLSearchParams({ term: termId ?? '', course: item.courseId, tab: 'materials' }) })),
    }, missing,
  };
}
export type DotSnapshot = NonNullable<ReturnType<typeof dotSnapshot>>;
export const dotJson = (snapshot: DotSnapshot) => JSON.stringify(snapshot, null, 2);
