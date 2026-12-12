import { createTimerBar } from '../desk/timer-bar.ts';
import { prepareDesk } from '../desk/ui.ts';
import { cloudEnabled } from '../desk/client.ts';
import { inTerm, type Assessment, type DeskData } from '../academic/model.ts';
import {
  defaultSettings, phaseNames, phases, tracks, type Exam, type Review, type Session, type Settings, type Split, type StudyData, type Track,
} from './model.ts';
import { calculateBudget, timerMs } from './planning.ts';
import {
  channelName, exportBackupBlob, importBackupFile, LegacyStudyUpgradeError, openStudyRepository,
  readLegacyStudy, requireCurrent, type StudyRepository,
} from './storage.ts';
import { targetsOf } from './statistics.ts';
import { localClock, monday, shiftDay, validDay, validTimezone } from './time.ts';
import {
  allocationText, budgetPreview, history, overview, planView, qualityOptions, recordsView, reviewView,
  settingsView, stageText, subjectOptions, timerCard, timerText, type RecordFilters,
} from './views.ts';
import { setupOffline } from './offline.ts';

const container = document.querySelector<HTMLElement>('#study')!;
const content = container.querySelector<HTMLElement>('#study-content')!;
const status = container.querySelector<HTMLElement>('#study-status')!;
const policy = container.querySelector<HTMLTemplateElement>('#study-policy')!;
const views = ['overview', 'plan', 'records', 'policy', 'settings', 'review'] as const;
type View = typeof views[number];
let active: View = location.hash === '#study-exams' ? 'plan' : 'overview';
let data: DeskData;
let repository: StudyRepository;
let timerBar: ReturnType<typeof createTimerBar> | undefined;
let legacySnapshot: StudyData | undefined;
let week = '';
let reviewWeek = '';
let examId = '';
let sessionId = '';
let draft: { week: string; minutes?: number[]; focus?: string } | undefined;
let filters: RecordFilters = { track: '', subject: '', week: '', page: 0 };
let renderedMinute = '';
let busy = false;
let dialog: HTMLDialogElement | undefined;
let pendingRefresh = false;
let draftForm: HTMLFormElement | undefined;
let channel: BroadcastChannel | undefined;
const now = () => localClock(Date.now(), data.settings.timezone);
const currentWeek = () => monday(now().day);
const read = (fields: FormData, key: string) => String(fields.get(key) ?? '');
const integer = (fields: FormData, key: string) => Number(read(fields, key));
const clearText = () => notify('');

function notify(message: string, error = false) {
  status.textContent = message;
  status.toggleAttribute('data-error', error);
}

function report(error: unknown) {
  const message = error instanceof Error ? error.message : '保存或读取失败，请稍后重试。';
  notify(`操作未完成。 ${message}`, true);
  if (dialog?.open) dialog.querySelector<HTMLElement>('[role="alert"]')!.textContent = message;
}

function updateView(target: View, section?: string) {
  clearText();
  active = target;
  render();
  const destination = section ? document.getElementById(section) : content;
  destination?.focus({ preventScroll: true });
  (section ? destination : container)?.scrollIntoView({ block: 'start', behavior: 'instant' });
}

function assessmentFields(form: HTMLFormElement) {
  const fields = new FormData(form);
  const official = form.dataset.form === 'exam' ? fields.get('certainty') === 'confirmed' :
    fields.get('kind') === 'exam' && fields.get('certainty') === 'confirmed';
  const officialFields = form.querySelector<HTMLElement>('[data-official-fields]');
  if (officialFields) officialFields.hidden = !official;
  const date = form.elements.namedItem('day') as HTMLInputElement;
  date.disabled = fields.get('certainty') === 'unknown';
  date.required = !date.disabled;
}

function render() {
  if (legacySnapshot) {
    const time = localClock(Date.now(), legacySnapshot.settings.timezone);
    content.innerHTML = `<section class="study-card">
      <h2>旧数据只读模式</h2>
      <p>数据库升级未完成。你可以查看历史或导出完整的 v1 备份。原计时会保留，升级成功后可以继续。</p>
      <div class="study-actions">
        <button type="button" class="study-action primary" data-action="export-legacy">导出 v1 备份</button>
        <button type="button" class="study-action" data-action="retry-upgrade">重试升级</button>
      </div>
    </section>${history(legacySnapshot, time, filters, true)}`;
    content.setAttribute('aria-busy', 'false');
    return;
  }
  timerBar?.sync(data);
  const open = [...content.querySelectorAll<HTMLDetailsElement>('details[data-keep][open]')].map(item => item.dataset.keep);
  const time = now();
  renderedMinute = `${time.day}:${time.minute}`;
  const current = currentWeek();
  let markup: string;
  switch (active) {
    case 'overview': markup = overview(data, time); break;
    case 'plan':
      markup = planView(data, time, week || current, {
        draftMinutes: draft?.week === week ? draft?.minutes : undefined,
        draftFocus: draft?.week === week ? draft?.focus : undefined,
        exam: data.exams.find(exam => exam.id === examId),
      });
      break;
    case 'records':
      markup = recordsView(data, time, filters, data.sessions.find(session => session.id === sessionId));
      break;
    case 'policy': markup = policy.innerHTML; break;
    case 'settings': markup = settingsView(data); break;
    case 'review': markup = reviewView(data, time, reviewWeek || current); break;
  }
  content.innerHTML = markup;
  content.querySelectorAll<HTMLFormElement>('form[data-form="assessment"], form[data-form="exam"]').forEach(assessmentFields);
  content.setAttribute('aria-busy', 'false');
  for (const item of content.querySelectorAll<HTMLDetailsElement>('details[data-keep]')) {
    if (open.includes(item.dataset.keep)) item.open = true;
  }
  for (const button of container.querySelectorAll<HTMLButtonElement>('[data-view]')) {
    if (button.dataset.view === active || (active === 'review' && button.dataset.view === 'records')) {
      button.setAttribute('aria-current', 'page');
    } else {
      button.removeAttribute('aria-current');
    }
  }
}

async function commit(change: Parameters<StudyRepository['update']>[0], message: string) {
  data = await repository.update(change);
  notify(message);
}

function showDialog(title: string, body: string) {
  dialog?.close();
  const element = document.createElement('dialog');
  const previousFocus = document.activeElement;
  element.className = 'study-card';
  element.setAttribute('aria-labelledby', 'study-dialog-title');
  element.innerHTML = `<h2 id="study-dialog-title">${title}</h2><div class="study-status" data-error role="alert"></div>${body}`;
  element.addEventListener('close', () => {
    element.remove();
    if (dialog === element) dialog = undefined;
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    else content.focus();
  }, { once: true });
  container.append(element);
  dialog = element;
  element.showModal();
}

function readPlan(fields: FormData) {
  const days = Array.from({ length: 7 }, (_, index) => integer(fields, `d${index}`));
  const before = days.map((_, index) => {
    const value = read(fields, `b${index}`);
    return value === '' ? null : Number(value);
  });
  return { days, before };
}

function previewPlan(form: HTMLFormElement) {
  if (!form.checkValidity()) return;
  const fields = new FormData(form);
  const { days, before } = readPlan(fields);
  const budget = calculateBudget(form.dataset.value!, days, before, data.exams, data.settings);
  const manual = fields.has('manual') ? tracks.map((_, index) => integer(fields, `t${index}`)) as Split : null;
  const matchesBudget = manual?.reduce((total, value) => total + value, 0) === budget.allocatable;
  const preview = form.querySelector<HTMLElement>('#study-budget-preview')!;
  preview.innerHTML = budgetPreview(budget, matchesBudget ? manual : null);
  if (manual && !matchesBudget) {
    const mismatch = document.createElement('p');
    mismatch.className = 'study-muted';
    mismatch.textContent = '自定目标尚未配平，以上显示自动分配。';
    preview.append(mismatch);
  }
  for (const field of form.querySelectorAll<HTMLElement>('[data-day-phase]')) {
    field.textContent = allocationText(budget.days[Number(field.dataset.dayPhase)]);
  }
  if (!manual) {
    tracks.forEach((_, index) => {
      const target = form.elements.namedItem(`t${index}`) as HTMLInputElement;
      target.value = String(budget.targets[index]);
    });
  }
}

function downloadBackup(snapshot: StudyData) {
  const url = URL.createObjectURL(exportBackupBlob(snapshot));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `hikari-study-${localClock(Date.now(), snapshot.settings.timezone).day}.json`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function replace<T>(items: T[], predicate: (item: T) => boolean, value: T) {
  const index = items.findIndex(predicate);
  if (index >= 0) items[index] = value;
  else items.push(value);
}

async function saveForm(form: HTMLFormElement) {
  const fields = new FormData(form);
  const key = form.dataset.value ?? '';
  const text = (name: string) => read(fields, name).trim();
  if (form.dataset.form === 'session') {
    const day = text('day');
    const original = key ? data.sessions.find(item => item.id === key) : undefined;
    if (!validDay(day) || (day > now().day && day !== original?.day)) {
      throw new Error('学习日期必须是今天或更早；已有记录可保留原日期。');
    }
    const record: Session = {
      id: key || crypto.randomUUID(), day, subjectId: text('subjectId'),
      minutes: integer(fields, 'minutes'), quality: text('quality'), note: text('note'),
    };
    await commit(state => {
      const existing = key ? state.sessions.find(item => item.id === key) : undefined;
      if (key) requireCurrent(existing, original);
      if (day > localClock(Date.now(), state.settings.timezone).day && day !== existing?.day) {
        throw new Error('当前时区下学习日期晚于今天，请核对日期后重试。');
      }
      replace(state.sessions, item => item.id === record.id, record);
    }, '学习记录已保存。');
    sessionId = '';
    dialog?.close();
  } else {
    switch (form.dataset.form) {
      case 'timer': {
        const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
        await timerBar?.start(submit, text('subjectId'));
        break;
      }
      case 'plan': {
        const { days, before } = readPlan(fields);
        const manual = fields.has('manual') ? tracks.map((_, index) => integer(fields, `t${index}`)) as Split : null;
        await commit(state => {
          if (key < monday(localClock(Date.now(), state.settings.timezone).day)) throw new Error('这周已结束，预算快照已保留。');
          if (before.some((value, index) => value !== null && value > days[index])) throw new Error('考前分钟数不可超过当日可用时间。');
          const budget = calculateBudget(key, days, before, state.exams, state.settings);
          if (manual && manual.reduce((sum, value) => sum + value, 0) !== budget.allocatable) {
            throw new Error(`自定目标合计应为 ${budget.allocatable} 分钟。`);
          }
          const previous = state.plans.find(plan => plan.week === key);
          requireCurrent(previous, data.plans.find(plan => plan.week === key));
          replace(state.plans, plan => plan.week === key, {
            week: key, minutes: days, beforeExam: before, budget, manual, focus: draft?.week === key ? draft.focus ?? previous?.focus ?? '' : previous?.focus ?? '',
            previousTargets: previous ? targetsOf(previous) : null, revision: (previous?.revision ?? 0) + 1, updatedAt: Date.now(),
          });
        }, '周计划快照已保存。');
        draft = undefined;
        break;
      }
      case 'exam': {
        const certainty = (text('certainty') || 'confirmed') as Assessment['certainty'];
        const demote = certainty !== 'confirmed';
        if (demote && !confirm(`对象：校内考试「${text('name') || '未命名考试'}」。\n后果：改为${certainty === 'tentative' ? '暂定' : '未定'}后将保留在学业日程，但会退出 Study 的自动学习阶段与预算试算。\n\n确认更改日期状态？`)) return;
        const exam: Exam = {
          id: key || crypto.randomUUID(), name: text('name'), subjectId: text('subjectId'), day: text('day'),
          start: text('start'), end: text('end'), importance: text('importance') as Exam['importance'],
          mastery: text('mastery') as Exam['mastery'], status: text('status') as Exam['status'], note: data.exams.find(item => item.id === key)?.note ?? '',
        };
        if (exam.start && exam.end && exam.start >= exam.end) throw new Error('考试结束时间必须晚于开始时间。');
        await commit(state => {
          const previous = state.exams.find(item => item.id === key);
          if (key) requireCurrent(previous, data.exams.find(item => item.id === key));
          if (exam.status === 'completed') exam.closedAt = previous?.closedAt ?? Date.now();
          const original = data.academic.assessments.find(item => item.examId === key);
          const metadata = state.academic.assessments.find(item => item.examId === key);
          requireCurrent(metadata, original);
          const prepare = text('prepare');
          const required = fields.has('required');
          const school = state.subjects.some(item => item.id === exam.subjectId && item.track === 'school');
          const term = state.academic.terms.find(item => inTerm(exam.day || previous?.day || '', item) &&
            (!item.archived || item.id === metadata?.termId || demote));
          if (demote && (!previous || !term || !school)) {
            throw new Error('请为校内考试选择所属学期内的日期，或先建立学期。');
          }
          if ((prepare || required) && (!term || !school)) throw new Error('准备窗口和必需考核需要对应一个学期内的校内科目。');
          if (demote) state.exams = state.exams.filter(item => item.id !== exam.id);
          else replace(state.exams, item => item.id === exam.id, exam);
          if (term && school && (demote || metadata || prepare || required)) {
            const assessment: Assessment = {
              id: metadata?.id ?? exam.id, examId: demote ? '' : exam.id, termId: term.id, subjectId: exam.subjectId,
              kind: 'exam', certainty, title: exam.name, status: exam.status, day: exam.day,
              time: exam.end, prepare, required,
            };
            if (demote) {
              const { id, start, importance, mastery, note, closedAt } = exam;
              assessment.examDraft = { id, start, importance, mastery, note, ...(closedAt !== undefined ? { closedAt } : {}) };
            }
            replace(state.academic.assessments, item => item.id === assessment.id, assessment);
          }
        }, demote ? '考核已更新，当前阶段已重新计算。' : '考试已保存，当前阶段已重新计算。');
        examId = '';
        break;
      }
      case 'assessment': {
        const row: Assessment = {
          id: key || crypto.randomUUID(), examId: '', termId: text('termId'), subjectId: text('subjectId'),
          title: text('title'), kind: text('kind') as Assessment['kind'], certainty: text('certainty') as Assessment['certainty'],
          status: text('status') as Assessment['status'], day: text('certainty') === 'unknown' ? '' : text('day'),
          time: text('time'), prepare: text('prepare'), required: fields.has('required'),
        };
        const formal = row.kind === 'exam' && row.certainty === 'confirmed';
        if (formal && !confirm(`对象：考核事项「${row.title}」。\n后果：确认正式日期后将关联为 Study 正式考试，影响后续自动学习阶段判定与预算试算。\n\n确认转为正式考试？`)) return;
        await commit(state => {
          const original = state.academic.assessments.find(item => item.id === key);
          requireCurrent(original, data.academic.assessments.find(item => item.id === key));
          if (key && (!original || original.examId)) throw new Error('事项已变更，请重新打开日程。');
          const draft = original?.examDraft;
          if (formal) {
            const examKey = draft?.id ?? row.id;
            if (state.exams.some(item => item.id === examKey)) throw new Error('此事项已关联正式考试。');
            const start = text('start');
            if (start && row.time && start >= row.time) throw new Error('考试结束时间必须晚于开始时间。');
            row.examId = examKey;
            state.exams.push({
              id: examKey, subjectId: row.subjectId, name: row.title, day: row.day, start, end: row.time,
              importance: text('importance') as Exam['importance'], mastery: draft?.mastery ?? 'new', status: row.status, note: draft?.note ?? '',
              ...(row.status === 'completed' ? { closedAt: draft?.closedAt ?? Date.now() } : {}),
            });
          } else if (row.kind === 'exam' && draft) {
            row.examDraft = draft;
          }
          replace(state.academic.assessments, item => item.id === row.id, row);
        }, '考核或任务已保存。');
        break;
      }
      case 'settings': {
        const timezone = text('timezone');
        if (!validTimezone(timezone)) throw new Error('请输入有效的 IANA 时区，例如 Asia/Shanghai。');
        const ratios = Object.fromEntries(phases.map(phase => [
          phase, tracks.map((_, index) => integer(fields, `ratio-${phase}-${index}`)),
        ])) as Settings['ratios'];
        if (phases.some(phase => ratios[phase].reduce((sum, value) => sum + value, 0) !== 100)) {
          throw new Error('每个阶段的三类比例相加必须为 100%。');
        }
        await commit(state => {
          requireCurrent(state.settings, data.settings);
          state.settings = {
            timezone, ratios, buffer: integer(fields, 'buffer'), override: text('override') as Settings['override'],
            vacation: fields.has('vacation'), untimedExam: text('untimedExam') as Settings['untimedExam'],
          };
        }, '设置已保存。已有计划仍使用原预算快照。');
        break;
      }
      case 'subject-add':
        await commit(state => {
          state.subjects.push({ id: crypto.randomUUID(), track: key as Track, name: text('name'), archived: false });
        }, '已添加。');
        break;
      case 'subject':
        await commit(state => {
          const subject = state.subjects.find(item => item.id === key);
          if (!subject) throw new Error('这个科目已不存在。');
          requireCurrent(subject, data.subjects.find(item => item.id === key));
          if (subject.track === 'school' && subject.name !== text('name')) {
            state.academic.aliases.push({ subjectId: subject.id, name: subject.name });
          }
          subject.name = text('name');
        }, '名称已更新。');
        break;
      case 'review': {
        const review: Review = {
          week: key, balance: text('balance'), knowledge: text('knowledge'), results: text('results'),
          issues: text('issues'), nextFocus: text('nextFocus'),
        };
        await commit(state => {
          requireCurrent(state.reviews.find(item => item.week === key), data.reviews.find(item => item.week === key));
          replace(state.reviews, item => item.week === key, review);
        }, '复盘已保存。');
        break;
      }
    }
  }
  render();
}

async function action(button: HTMLButtonElement) {
  if (button.dataset.view) {
    const view = button.dataset.view as View;
    if (view === 'plan') week = currentWeek();
    updateView(view);
    return;
  }
  const key = button.dataset.value ?? '';
  switch (button.dataset.action) {
    case 'settings': updateView('settings'); return;
    case 'plan': week = currentWeek(); updateView('plan'); return;
    case 'record': sessionId = ''; updateView('records', 'study-record'); return;
    case 'timer': updateView('records', 'study-timer'); return;
    case 'exams': if (active !== 'plan') week = currentWeek(); examId = ''; updateView('plan', 'study-exams'); return;
    case 'review': reviewWeek = key || currentWeek(); updateView('review'); return;
    case 'edit-exam': examId = key; updateView('plan', 'study-exams'); return;
    case 'edit-session': sessionId = key; updateView('records', 'study-record'); return;
    case 'select-week':
      if (!validDay(key) || !validDay(shiftDay(key, 6))) return;
      week = key;
      updateView('plan');
      return;
    case 'copy-week': {
      const form = button.form!;
      const previous = data.plans.find(plan => plan.week === shiftDay(form.dataset.value!, -7));
      if (previous) {
        previous.minutes.forEach((minutes, index) => {
          (form.elements.namedItem(`d${index}`) as HTMLInputElement).value = String(minutes);
        });
        previewPlan(form);
        notify('已填入上周可用时间。保存周计划后生效。');
      }
      return;
    }
    case 'next-week': {
      week = shiftDay(key, 7);
      const currentPlan = data.plans.find(plan => plan.week === key);
      const nextPlan = data.plans.find(plan => plan.week === week);
      draft = nextPlan ? undefined : {
        week, minutes: currentPlan?.minutes,
        focus: (button.form?.elements.namedItem('nextFocus') as HTMLTextAreaElement | null)?.value ?? data.reviews.find(item => item.week === key)?.nextFocus,
      };
      updateView('plan');
      return;
    }
    case 'quick-minute':
      draftForm = button.form ?? undefined;
      (button.form?.elements.namedItem('minutes') as HTMLInputElement).value = key;
      return;
    case 'record-page':
      filters.page = Number(key);
      render();
      focusHistory();
      return;
    case 'close-dialog': dialog?.close(); return;
    case 'export': downloadBackup(await repository.read()); notify('备份文件已生成。'); return;
    case 'import': if (cloudEnabled) { location.assign('/desk/data/'); return; } container.querySelector<HTMLInputElement>('#study-backup-file')?.click(); return;
    case 'reset-ratios':
      if (!confirm('对象：五个学习阶段的默认三轨比例与 10% 机动时间。\n后果：将覆盖当前阶段比例与机动时间设置（保存设置后生效；已保存的历史周预算继续使用原快照）。\n\n确认恢复默认设置？')) return;
      await commit(state => {
        requireCurrent(state.settings, data.settings);
        const defaults = defaultSettings();
        state.settings.ratios = defaults.ratios;
        state.settings.buffer = defaults.buffer;
      }, '已恢复默认比例与机动时间。');
      break;
    case 'delete-assessment': {
      const target = data.academic.assessments.find(row => row.id === key);
      const label = target ? `${target.title}${target.day ? `（${target.day}）` : ''}` : '该考核或任务';
      if (!confirm(`对象：考核/任务「${label}」。\n后果：确认后将从当前学业日程永久删除，无法撤销。\n\n确认删除这条事项？`)) return;
      await commit(state => {
        const item = state.academic.assessments.find(row => row.id === key);
        requireCurrent(item, data.academic.assessments.find(row => row.id === key));
        if (!item || item.examId) throw new Error('事项已变更，请重新打开日程。');
        state.academic.assessments = state.academic.assessments.filter(row => row.id !== key);
      }, '事项已删除。');
      break;
    }
    case 'delete-exam': {
      const target = data.exams.find(item => item.id === key);
      const label = target ? `${target.name}（${target.day}）` : '该考试';
      if (!confirm(`对象：考试「${label}」。\n后果：确认后将永久删除这场考试，并立即重算 Study 当前学习阶段与周预算试算，无法撤销。\n\n确认删除这场考试？`)) return;
      await commit(state => {
        requireCurrent(state.exams.find(item => item.id === key), data.exams.find(item => item.id === key));
        state.exams = state.exams.filter(exam => exam.id !== key);
      }, '考试已删除。');
      if (examId === key) examId = '';
      break;
    }
    case 'complete-exam':
    case 'cancel-exam':
      await commit(state => {
        const exam = state.exams.find(item => item.id === key);
        if (!exam) throw new Error('该考试已不存在。');
        requireCurrent(exam, data.exams.find(item => item.id === key));
        exam.status = button.dataset.action === 'complete-exam' ? 'completed' : 'cancelled';
        exam.closedAt = exam.status === 'completed' ? Date.now() : undefined;
      }, '考试状态已更新，当前阶段已重新计算。');
      break;
    case 'delete-session': {
      const target = data.sessions.find(item => item.id === key);
      const subject = target ? data.subjects.find(item => item.id === target.subjectId)?.name ?? '未知科目' : '';
      const label = target ? `${subject} · ${target.day} · ${target.minutes} 分钟` : '该学习记录';
      if (!confirm(`对象：学习记录「${label}」。\n后果：确认后将永久删除该条记录，本周投入与历史统计会立即重算且无法撤销。\n\n确认删除这条学习记录？`)) return;
      await commit(state => {
        requireCurrent(state.sessions.find(item => item.id === key), data.sessions.find(item => item.id === key));
        state.sessions = state.sessions.filter(session => session.id !== key);
      }, '学习记录已删除。');
      if (sessionId === key) sessionId = '';
      break;
    }
    case 'archive':
    case 'move-up':
    case 'move-down':
      await commit(state => {
        const index = state.subjects.findIndex(subject => subject.id === key);
        const subject = state.subjects[index];
        if (!subject) throw new Error('这个科目已不存在。');
        requireCurrent(subject, data.subjects.find(item => item.id === key));
        if (button.dataset.action === 'archive') {
          subject.archived = !subject.archived;
          return;
        }
        const peers = state.subjects.filter(item => item.track === subject.track);
        const offset = button.dataset.action === 'move-up' ? -1 : 1;
        const adjacent = peers[peers.indexOf(subject) + offset];
        if (adjacent) {
          const adjacentIndex = state.subjects.indexOf(adjacent);
          [state.subjects[index], state.subjects[adjacentIndex]] = [adjacent, subject];
        }
      }, '科目与项目设置已更新。');
      break;
    case 'pause-timer':
    case 'resume-timer':
    case 'finish': {
      if (data.timer?.id !== key) return;
      const action = button.dataset.action;
      await timerBar?.act(button, action === 'finish' ? 'finish' : action === 'pause-timer' ? 'pause' : 'resume', data.timer);
      return;
    }
    case 'discard-timer': {
      const target = data.timer?.id === key ? data.timer : undefined;
      const subject = target ? data.subjects.find(item => item.id === target.subjectId)?.name ?? '未知科目' : '当前计时';
      const mins = target ? Math.max(0, Math.round(timerMs(target, Date.now()) / 60_000)) : 0;
      if (!confirm(`对象：正在进行的计时「${subject}（已计约 ${mins} 分钟）」。\n后果：确认后将丢弃本次计时状态，已计时间不会记入学习记录且无法恢复。\n\n确认放弃本次计时？`)) return;
      await commit(state => {
        if (state.timer?.id !== key) throw new Error('该计时已在另一个窗口结束。');
        requireCurrent(state.timer, data.timer);
        state.timer = null;
      }, '本次计时已放弃。');
      break;
    }
    default: return;
  }
  render();
}

async function handleImport(file: File) {
  if (cloudEnabled) { location.assign('/desk/data/'); return; }
  const restored = await importBackupFile(file);
  const before = await repository.read();
  showDialog('恢复本地备份', `<p>备份包含 ${restored.sessions.length} 条学习记录、${restored.exams.length} 场考试、${restored.plans.length} 份周计划和 ${restored.reviews.length} 份复盘。恢复后将覆盖本浏览器的 Study 和 Academic 数据（含 ${restored.academic.terms.length} 个学期）。备份中${restored.timer ? '有' : '没有'}未结算计时。可以先导出当前数据。</p>
    <div class="study-actions"><button class="study-action" type="button" data-action="backup-before">先导出当前数据</button>
    <button class="study-action" type="button" data-action="close-dialog">取消</button>
    <span class="study-danger-group"><button class="study-action danger" type="button" data-action="confirm-restore">确认覆盖并恢复</button></span></div>`);
  dialog?.querySelector('[data-action="backup-before"]')?.addEventListener('click', () => {
    try { downloadBackup(before); }
    catch (error) { report(error); }
  });
  dialog?.querySelector('[data-action="confirm-restore"]')?.addEventListener('click', () => run(async () => {
    data = await repository.restore(before, restored);
    notify('完整备份已恢复。');
    dialog?.close();
    week = '';
    reviewWeek = '';
    examId = '';
    sessionId = '';
    draft = undefined;
    filters = { track: '', subject: '', week: '', page: 0 };
    render();
  }));
}

function focusHistory(name?: string) {
  const replacement = name ? content.querySelector<HTMLSelectElement>(`[data-form="filter"] select[name="${name}"]`) : null;
  (replacement ?? content.querySelector<HTMLSelectElement>('[data-form="filter"] select'))?.focus({ preventScroll: true });
}

async function run(task: () => Promise<void>) {
  if ((!repository && !legacySnapshot) || busy) return;
  busy = true;
  try {
    await task();
  } catch (error) {
    report(error);
  } finally {
    busy = false;
  }
}

container.addEventListener('click', event => {
  const button = (event.target as Element | null)?.closest<HTMLButtonElement>('button[data-action], button[data-view]');
  if (!button) return;
  if (legacySnapshot) {
    switch (button.dataset.action) {
      case 'export-legacy':
        void run(async () => {
          downloadBackup(await readLegacyStudy());
          notify('v1 备份文件已生成。');
        });
        break;
      case 'retry-upgrade':
        if (!busy) location.reload();
        break;
      case 'record-page':
        filters.page = Number(button.dataset.value);
        render();
        focusHistory();
        break;
    }
    return;
  }
  if (!repository) {
    if (button.dataset.view === 'policy') {
      content.replaceChildren(policy.content.cloneNode(true));
      content.setAttribute('aria-busy', 'false');
    }
    return;
  }
  void run(() => action(button));
});

container.addEventListener('submit', event => {
  const form = event.target as HTMLFormElement;
  event.preventDefault();
  if (repository && form.dataset.form !== 'filter') void run(() => saveForm(form));
});

container.addEventListener('change', event => {
  const control = event.target as HTMLInputElement | HTMLSelectElement;
  if (control.id === 'study-week-picker') {
    week = control.value;
    render();
    document.getElementById(control.id)?.focus({ preventScroll: true });
    return;
  }
  const form = control.form;
  if (!form || (!data && !legacySnapshot)) return;
  if (['assessment', 'exam'].includes(form.dataset.form ?? '') && ['certainty', 'kind'].includes(control.name)) assessmentFields(form);
  if (form.dataset.form === 'filter') {
    const fields = new FormData(form);
    filters = { week: read(fields, 'week'), track: read(fields, 'track'),
      subject: control.name === 'track' ? '' : read(fields, 'subject'), page: 0 };
    render();
    focusHistory(control.name);
  }
  if (control.name === 'track' && (form.dataset.form === 'session' || form.dataset.form === 'timer')) {
    const track = control.value as Track;
    (form.elements.namedItem('subjectId') as HTMLSelectElement).innerHTML = subjectOptions(data, track);
    const quality = form.elements.namedItem('quality') as HTMLSelectElement | null;
    if (quality) quality.innerHTML = qualityOptions(track);
  }
});

container.addEventListener('input', event => {
  const control = event.target as HTMLInputElement;
  const form = control.form;
  if (form && content.contains(form) && form.dataset.form && !['filter', 'timer'].includes(form.dataset.form)) draftForm = form;
  if (control.form?.dataset.form === 'plan' && control.name !== 'focus') previewPlan(control.form);
});

container.addEventListener('change', event => {
  const control = event.target as HTMLInputElement;
  if (control.id !== 'study-backup-file' || !control.files?.length) return;
  const file = control.files[0];
  control.value = '';
  if (repository) void run(() => handleImport(file));
});

function updateClock() {
  if (!data || document.hidden) return;
  const clock = document.getElementById('study-timer-clock');
  if (clock) clock.textContent = timerText(data, Date.now());
  const warning = document.getElementById('study-timer-long');
  if (warning && data.timer) warning.hidden = timerMs(data.timer, Date.now()) < 14_400_000;
  const time = now();
  if (busy || container.querySelector('dialog[open]') || renderedMinute === `${time.day}:${time.minute}`) return;
  const dayChanged = !renderedMinute.startsWith(time.day + ':');
  if (dayChanged && (active === 'records' || active === 'review' || active === 'plan')) {
    // Keep the old rendered day while editing so a deferred tick can retry.
    if (draftForm?.isConnected || document.activeElement?.closest('form') ||
        (active === 'records' && sessionId)) return;
    render();
  } else if (active === 'overview') {
    render();
  } else if (active === 'plan') {
    const stage = stageText(data, time);
    content.querySelector<HTMLElement>('[data-stage-name]')!.textContent = phaseNames[stage.phase];
    content.querySelector<HTMLElement>('[data-stage-reason]')!.textContent = stage.reason;
  }
  renderedMinute = `${time.day}:${time.minute}`;
}

async function refresh() {
  if (!repository || busy || container.querySelector('dialog[open]')) {
    pendingRefresh = true;
    return;
  }
  if (draftForm?.isConnected || document.activeElement?.closest('form')) {
    pendingRefresh = true;
    return;
  }
  pendingRefresh = false;
  const next = await repository.read();
  if (busy || container.querySelector('dialog[open]') || draftForm?.isConnected || document.activeElement?.closest('form')) {
    pendingRefresh = true;
    return;
  }
  if (JSON.stringify(data) !== JSON.stringify(next)) {
    data = next;
    render();
  }
  updateClock();
}

try {
  await prepareDesk(container, content);
  repository = await openStudyRepository();
  data = await repository.read();
  timerBar = createTimerBar(container, content, {
    repository: () => repository,
    localBar: false,
    notify,
    onChange: latest => {
      if (draftForm?.isConnected) {
        // Keep the edit snapshot used for optimistic checks and refresh only the timer card.
        data = { ...data, timer: latest.timer };
        const card = content.querySelector('#study-timer');
        if (card) card.outerHTML = timerCard(data);
        pendingRefresh = true;
        return;
      }
      data = latest;
      render();
    },
  });
  if (typeof BroadcastChannel === 'function') {
    channel = new BroadcastChannel(channelName);
    channel.addEventListener('message', () => void refresh().catch(report));
  }
  window.addEventListener('focus', () => void refresh().catch(report));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refresh().catch(report);
  });
  setInterval(() => {
    updateClock();
    if (pendingRefresh && !document.hidden && !busy && !container.querySelector('dialog[open]') &&
      !draftForm?.isConnected && !document.activeElement?.closest('form')) {
      void refresh().catch(report);
    }
  }, 1000);
  setInterval(() => { if (cloudEnabled && !document.hidden) void refresh().catch(report); }, 30_000);
  window.addEventListener('online', () => void refresh().catch(report));
  render();
  const showSchedule = () => {
    if (location.hash === '#study-exams') updateView('plan', 'study-exams');
  };
  showSchedule();
  window.addEventListener('hashchange', showSchedule);
} catch (error) {
  report(error);
  if (error instanceof LegacyStudyUpgradeError) {
    try {
      legacySnapshot = await readLegacyStudy();
    } catch {
      // A damaged or already migrated database is not a readable v1 snapshot.
    }
  }
  if (legacySnapshot) {
    for (const button of container.querySelectorAll<HTMLButtonElement>('button[data-view]')) button.disabled = true;
    render();
  } else {
    content.setAttribute('aria-busy', 'false');
    content.textContent = cloudEnabled ? '暂时无法读取云端数据，请检查登录、网络或打开数据中心。原始旧数据会保留。' : '暂时无法打开本地数据库。请检查浏览器存储权限，关闭其他工作台窗口后刷新。如需从备份恢复，请打开学业中心。';
  }
}

setupOffline(container.querySelector<HTMLElement>('#study-pwa')!);
