import { currentTerm, inTerm, type DeskData } from '../academic/model.ts';
import { prepTaskIsActionable, type PrepTask } from '../prep/model.ts';
import type { Session, Timer } from '../study/model.ts';
import { timerMs } from '../study/planning.ts';
import { channelName, requireCurrent, type StudyRepository } from '../study/storage.ts';
import { localClock, monday, validDay } from '../study/time.ts';
import { qualityOptions, sessionForm, subjectName, timerText } from '../study/views.ts';
import { pendingWriteMessage, type openCloudRepository, type PrepWrite } from './repository.ts';

type TimerContext = { timerId: string; prepTaskId: string; taskTitle: string; termId: string; courseId: string; week: string };
type Repository = StudyRepository & Partial<Pick<Awaited<ReturnType<typeof openCloudRepository>>,
  'updateWithOutcome' | 'prepProtocol' | 'taskVersions'>>;
type TimerAction = 'pause' | 'resume' | 'finish';
const contextKey = 'hikari-desk-timer-context';
const activeMessage = '已有一项活动计时。请先在工作台计时条暂停或结算，结算后可开始新的计时。';

function timerContext(timer: Timer): TimerContext | undefined {
  try {
    const value: TimerContext | null = JSON.parse(sessionStorage.getItem(contextKey) ?? 'null');
    if (value?.timerId === timer.id && value.courseId === timer.subjectId && typeof value.taskTitle === 'string') return value;
  } catch {
    // Storage can be unavailable. The week and subject still identify eligible tasks.
  }
}

function storeContext(value?: TimerContext) {
  try {
    if (value) sessionStorage.setItem(contextKey, JSON.stringify(value));
    else sessionStorage.removeItem(contextKey);
  } catch {
    // The timer itself has already been saved by the repository.
  }
}

function eligibleTasks(data: DeskData, subject: string, day: string) {
  const week = monday(day);
  return (data.prepTasks ?? []).filter(task => prepTaskIsActionable(task) && task.courseId === subject && task.week === week)
    .sort((a, b) => a.position - b.position);
}

function canRecordResult(data: DeskData, session: Pick<Session, 'subjectId' | 'day'>) {
  const term = currentTerm(data);
  return term && !term.archived && inTerm(session.day, term) &&
    data.subjects.some(subject => subject.id === session.subjectId && subject.track === 'school');
}

export function createTimerBar(root: HTMLElement, content: HTMLElement, options: {
  repository: () => Repository | undefined;
  onChange?: (data: DeskData) => void;
  notify?: (text: string, error?: boolean) => void;
  localBar?: boolean;
}) {
  let data: DeskData | undefined;
  let modal: HTMLDialogElement | undefined;
  let busy = false;
  let reading = false;
  let needsRead = false;
  let generation = 0;
  let feedback = '';
  let errorFeedback = false;
  let resultLink = '';
  const bars = new Set<ReturnType<typeof mountBar>>();
  const strip = root.querySelector('.workbench-strip');
  const primary = document.createElement('div');
  if (strip) strip.append(primary);
  else if (options.localBar !== false) content.before(primary);
  if (primary.isConnected) mount(primary);

  function mountBar(host: HTMLElement) {
    host.className = 'workbench-timer';
    host.innerHTML = `<div class="workbench-timer-row" hidden>
      <span class="workbench-timer-subject"><span aria-hidden="true" data-timer-dot>●</span> <span data-timer-subject></span></span>
      <span class="workbench-timer-clock" role="timer" aria-live="off" data-timer-clock></span>
      <span class="workbench-timer-actions">
        <button type="button" class="study-action" data-timer-toggle></button>
        <button type="button" class="study-action" data-timer-finish aria-label="结算计时">结算</button>
      </span>
    </div><p class="workbench-timer-warning" role="status" hidden>已达 4 小时，请核对时长。</p>
    <p class="workbench-timer-status" role="status" hidden><span></span>
      <a class="workbench-text-action" hidden>前往录入成果</a></p>`;
    const row = host.querySelector<HTMLElement>('.workbench-timer-row')!;
    const clock = host.querySelector<HTMLElement>('[data-timer-clock]')!;
    const subject = host.querySelector<HTMLElement>('[data-timer-subject]')!;
    const warning = host.querySelector<HTMLElement>('.workbench-timer-warning')!;
    const status = host.querySelector<HTMLElement>('.workbench-timer-status')!;
    const message = status.querySelector('span')!;
    const link = status.querySelector('a')!;
    const toggle = host.querySelector<HTMLButtonElement>('[data-timer-toggle]')!;
    const finish = host.querySelector<HTMLButtonElement>('[data-timer-finish]')!;
    toggle.addEventListener('click', () => void act(toggle, data?.timer?.runningSince === null ? 'resume' : 'pause'));
    finish.addEventListener('click', () => void act(finish, 'finish'));
    return { host, row, clock, subject, warning, status, message, link, toggle, finish };
  }

  function mount(host: HTMLElement) {
    const bar = mountBar(host);
    bars.add(bar);
    renderBars();
    return () => { bars.delete(bar); };
  }

  function tick(now = Date.now()) {
    if (!data?.timer) return;
    const text = timerText(data, now);
    const long = timerMs(data.timer, now) >= 14_400_000;
    for (const { clock, warning } of bars) {
      if (clock.textContent !== text) clock.textContent = text;
      if (warning.hidden === long) warning.hidden = !long;
    }
  }

  function renderBars() {
    const timer = data?.timer;
    for (const bar of bars) {
      if (!bar.host.isConnected) { bars.delete(bar); continue; }
      bar.host.hidden = !timer && !feedback;
      bar.row.hidden = !timer;
      if (!timer) bar.warning.hidden = true;
      bar.host.toggleAttribute('data-timer-paused', timer?.runningSince === null);
      bar.host.setAttribute('aria-busy', String(busy));
      bar.status.hidden = !feedback;
      bar.status.toggleAttribute('data-error', errorFeedback);
      if (bar.message.textContent !== feedback) bar.message.textContent = feedback;
      bar.link.hidden = !resultLink;
      if (resultLink) bar.link.href = resultLink;
      bar.toggle.disabled = bar.finish.disabled = busy;
      if (timer) {
        const name = subjectName(data!, timer.subjectId);
        if (bar.subject.textContent !== name) bar.subject.textContent = name;
        const action = timer.runningSince === null ? '继续' : '暂停';
        if (bar.toggle.textContent !== action) {
          bar.toggle.textContent = action;
          bar.toggle.setAttribute('aria-label', action + '计时');
        }
      }
    }
    tick();
  }

  function sync(next: DeskData) {
    generation += 1;
    if (data?.timer && data.timer.id !== next.timer?.id && !busy && !modal?.open) {
      feedback = '';
      resultLink = '';
    }
    data = next;
    renderBars();
  }

  function say(text: string, error = false) {
    feedback = text;
    errorFeedback = error;
    options.notify?.(text, error);
    renderBars();
  }

  async function refresh() {
    const repository = options.repository();
    if (!repository || !root.isConnected || root.inert) return;
    if (busy || reading) { needsRead = true; return; }
    reading = true;
    needsRead = false;
    const before = generation;
    try {
      const latest = await repository.read();
      if (before === generation && !busy && !root.inert) sync(latest);
    } catch {
      // Page-level refresh and the shared sync strip already report read errors.
    } finally {
      reading = false;
      if (needsRead && !busy) void refresh();
    }
  }

  if (typeof BroadcastChannel === 'function') {
    const channel = new BroadcastChannel(channelName);
    channel.addEventListener('message', () => void refresh());
  }
  setInterval(() => tick(), 1000);

  async function write(change: Parameters<StudyRepository['update']>[0], prep?: PrepWrite) {
    const repository = options.repository();
    if (!repository || root.inert) throw new Error('当前页面无法写入计时，请重新打开。');
    if (repository.updateWithOutcome) return repository.updateWithOutcome(change, undefined, prep);
    return { data: await repository.update(change), outcome: 'confirmed' as const };
  }

  function accept(saved: Awaited<ReturnType<typeof write>>, message: string) {
    sync(saved.data);
    options.onChange?.(saved.data);
    say(saved.outcome === 'confirmed' ? message : pendingWriteMessage(saved.outcome), saved.outcome === 'conflict');
  }

  function focusCurrent() {
    if (!data?.timer) return;
    if (primary.isConnected) {
      primary.querySelector<HTMLButtonElement>('[data-timer-toggle]')?.focus();
    } else {
      root.querySelector<HTMLButtonElement>('#study-timer button[data-action="pause-timer"], #study-timer button[data-action="resume-timer"]')?.focus();
    }
  }

  async function run(trigger: HTMLButtonElement, message: string, action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    trigger.disabled = true;
    resultLink = '';
    say(message);
    try {
      await action();
    } catch (error) {
      const text = '操作未完成。' + (error instanceof Error ? error.message : '请稍后重试。');
      say(text, true);
      if (modal?.open) modal.querySelector('[role="alert"]')!.textContent = text;
      needsRead = true;
    } finally {
      busy = false;
      trigger.disabled = false;
      renderBars();
      if (needsRead) void refresh();
    }
  }

  async function start(trigger: HTMLButtonElement, subjectId: string, task?: PrepTask) {
    if (busy) return;
    if (data?.timer) {
      say(activeMessage, true);
      focusCurrent();
      return;
    }
    const instant = Date.now();
    await run(trigger, '正在开始计时…', async () => {
      const id = crypto.randomUUID();
      const saved = await write(state => {
        if (state.timer) throw new Error(activeMessage);
        if (!state.subjects.some(subject => subject.id === subjectId && !subject.archived)) {
          throw new Error('请选择当前可用的科目或项目。');
        }
        if (task) {
          if (!prepTaskIsActionable(task)) throw new Error('该任务当前不可执行。');
          requireCurrent(state.prepTasks?.find(row => row.id === task.id), task);
        }
        state.timer = { id, subjectId, day: localClock(instant, state.settings.timezone).day,
          startedAt: instant, elapsedMs: 0, runningSince: instant };
      });
      storeContext(task ? { timerId: id, prepTaskId: task.id, taskTitle: task.title, termId: task.termId,
        courseId: task.courseId, week: task.week } : undefined);
      accept(saved, '计时已开始。');
    });
  }

  async function act(trigger: HTMLButtonElement, action: TimerAction, snapshotTimer = data?.timer) {
    if (!snapshotTimer || busy || modal?.open) return;
    const instant = Date.now();
    await run(trigger, action === 'resume' ? '正在继续计时…' : '正在暂停计时…', async () => {
      const saved = await write(state => {
        requireCurrent(state.timer, snapshotTimer);
        const timer = state.timer!;
        if (action === 'resume') timer.runningSince ??= Math.max(timer.startedAt, instant);
        else {
          timer.elapsedMs = timerMs(timer, instant);
          timer.runningSince = null;
        }
      });
      accept(saved, action === 'finish' ? '计时已暂停，请核对记录时长。' : '计时状态已保存。');
      if (action === 'finish') await showSettlement(trigger, saved.data, saved.outcome === 'confirmed' ? '' : pendingWriteMessage(saved.outcome));
    });
  }

  async function showSettlement(trigger: HTMLButtonElement, initial: DeskData, pauseNotice: string) {
    const snapshotTimer = initial.timer!;
    const context = timerContext(snapshotTimer);
    const repository = options.repository();
    const rolling = await repository?.prepProtocol?.() === 2;
    const versions = rolling ? await repository?.taskVersions?.(initial.prepTasks ?? []) ?? {} : {};
    const dialog = document.createElement('dialog');
    modal = dialog;
    dialog.className = 'study-card workbench-timer-dialog';
    dialog.setAttribute('aria-labelledby', 'workbench-timer-title');
    const today = localClock(Date.now(), initial.settings.timezone);
    const minutes = Math.max(1, Math.min(1440, Math.round(snapshotTimer.elapsedMs / 60_000)));
    dialog.innerHTML = '<h2 id="workbench-timer-title">结束并保存</h2>' +
      sessionForm(initial, today, undefined, { minutes, note: context?.taskTitle ?? '' }) +
      '<p class="workbench-timer-dialog-status" role="status"></p><p class="workbench-timer-dialog-status" role="alert"></p>';
    const form = dialog.querySelector('form')!;
    const inputs = form.querySelector<HTMLFieldSetElement>('[data-timer-fields]')!;
    const subject = form.elements.namedItem('subjectId') as HTMLSelectElement;
    const day = form.elements.namedItem('day') as HTMLInputElement;
    const quality = form.elements.namedItem('quality') as HTMLSelectElement;
    const tasks = form.querySelector<HTMLFieldSetElement>('[data-timer-tasks]')!;
    const continueToResult = form.querySelector<HTMLButtonElement>('[data-timer-result]')!;
    const status = dialog.querySelector<HTMLElement>('[role="status"]')!;
    status.textContent = pauseNotice;
    const selections = new Map<string, boolean>();
    let available: PrepTask[] = [];

    function syncChoices() {
      available = validDay(day.value) ? eligibleTasks(initial, subject.value, day.value) : [];
      tasks.querySelectorAll('label').forEach(label => label.remove());
      for (const task of available) {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.name = 'prepTask';
        input.value = task.id;
        input.checked = selections.get(task.id) ?? (task.id === context?.prepTaskId &&
          task.termId === context.termId && task.week === context.week);
        label.append(input, document.createTextNode(task.title));
        tasks.append(label);
      }
      tasks.hidden = !available.length;
      continueToResult.hidden = !canRecordResult(initial, { subjectId: subject.value, day: day.value });
    }

    form.addEventListener('change', event => {
      const field = event.target;
      if (field instanceof HTMLInputElement && field.name === 'prepTask') selections.set(field.value, field.checked);
      if (field === subject) {
        const track = initial.subjects.find(item => item.id === subject.value)!.track;
        quality.innerHTML = qualityOptions(track, quality.value);
      }
      if (field === subject || field === day) syncChoices();
    });
    form.querySelector('[data-timer-cancel]')!.addEventListener('click', () => dialog.close());
    dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
    form.addEventListener('submit', event => {
      event.preventDefault();
      event.stopPropagation();
      if (busy) return;
      const submitter = (event.submitter ?? form.querySelector('button[type="submit"]')) as HTMLButtonElement;
      const fields = new FormData(form);
      const record: Session = {
        id: snapshotTimer.id, day: day.value, subjectId: subject.value, minutes: Number(fields.get('minutes')),
        quality: String(fields.get('quality') ?? ''), note: String(fields.get('note') ?? '').trim(),
      };
      const selected = new Set(fields.getAll('prepTask'));
      const target = submitter === continueToResult;
      inputs.disabled = true;
      status.textContent = '正在保存计时记录…';
      dialog.querySelector('[role="alert"]')!.textContent = '';
      void run(submitter, '正在保存计时记录…', async () => {
        const selectedTasks = available.filter(row => selected.has(row.id));
        const unavailable: string[] = [];
        const intent: PrepWrite | undefined = rolling ? { type: 'timerFinish', selections: selectedTasks.flatMap(task => {
          const expected = versions[task.id];
          if (expected === undefined) { unavailable.push(task.title + '（已变更）'); return []; }
          return [{ id: task.id, expected }];
        }) } : undefined;
        const saved = await write(state => {
          requireCurrent(state.timer, snapshotTimer);
          if (!validDay(record.day) || record.day > localClock(Date.now(), state.settings.timezone).day) {
            throw new Error('学习日期必须是今天或更早。');
          }
          if (!state.subjects.some(item => item.id === record.subjectId && (!item.archived || item.id === snapshotTimer.subjectId))) {
            throw new Error('请选择当前可用的科目或项目。');
          }
          if (target && !canRecordResult(state, record)) throw new Error('该日期或科目当前无法关联学期成果，可先保存计时记录。');
          const latest = eligibleTasks(state, record.subjectId, record.day);
          for (const task of rolling ? [] : selectedTasks) {
            const current = latest.find(row => row.id === task.id);
            if (current && JSON.stringify(current) === JSON.stringify(task)) current.done = true;
            else unavailable.push(task.title + '（已变更）');
          }
          if (state.sessions.some(item => item.id === record.id)) throw new Error('该计时已经有一条学习记录。');
          state.sessions.push(record);
          state.timer = null;
        }, intent);
        const reasons = { missing: '已不存在', terminal: '已处置', done: '已完成', scope: '执行周或课程已变更',
          changed: '已变更', paused: '备考写入已暂停' };
        for (const skipped of ('skipped' in saved ? saved.skipped : undefined) ?? []) {
          unavailable.push((selectedTasks.find(task => task.id === skipped.id)?.title ?? skipped.id) + '（' + reasons[skipped.reason] + '）');
        }
        storeContext();
        const url = '/desk/academic/?' + new URLSearchParams({ view: 'results', subject: record.subjectId, session: record.id });
        if (target && (saved.outcome === 'pending' || unavailable.length)) resultLink = url;
        accept(saved, '学习记录已保存。' + (unavailable.length ? '已略过任务：' + unavailable.join('、') + '。' : ''));
        dialog.close();
        if (target && saved.outcome === 'confirmed' && !unavailable.length) location.assign(url);
      }).finally(() => {
        inputs.disabled = false;
        status.textContent = pauseNotice;
      });
    });
    const reader = trigger.closest('dialog[open]');
    (reader ?? root).append(dialog);
    dialog.addEventListener('close', () => {
      modal = undefined;
      dialog.remove();
      const action = trigger.dataset.action;
      const replacement = action && root.querySelector<HTMLButtonElement>(
        `#study-timer [data-action="${CSS.escape(action)}"]`);
      if (trigger.isConnected && !trigger.closest('[hidden]')) trigger.focus({ preventScroll: true });
      else if (replacement) replacement.focus({ preventScroll: true });
      else if (reader) reader.querySelector<HTMLButtonElement>('[data-prep-action="close-viewer"]')?.focus({ preventScroll: true });
      else content.focus({ preventScroll: true });
    }, { once: true });
    syncChoices();
    dialog.showModal();
    subject.focus();
  }

  return { sync, mount, act, start, focusCurrent };
}
