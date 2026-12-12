import { planningFile } from './handoff.ts';
import { proposalPanel } from './proposal-panel.ts';
import { cloudEnabled, client, owner } from '../desk/client.ts';
import { DotBindingLimitError, openCloudRepository, type VerifiedRead } from '../desk/repository.ts';
import { LegacyFenceError } from '../desk/migration.ts';
import { prepareDesk } from '../desk/ui.ts';
import { validDay, monday } from '../study/time.ts';
import { dotJson, dotSnapshot, snapshotText, type Binding, type DotSnapshot, type Observation } from './snapshot.ts';

const root = document.querySelector<HTMLElement>('#desk-dot');
if (root && cloudEnabled) void mount(root);

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}
function table(headers: string[], rows: (string | number | null | HTMLElement)[][], label: string) {
  const wrap = element('div');
  wrap.className = 'dot-table';
  wrap.tabIndex = 0;
  wrap.setAttribute('role', 'region');
  wrap.setAttribute('aria-label', label);
  const result = element('table');
  const head = result.createTHead().insertRow();
  for (const title of headers) {
    const cell = element('th', title);
    cell.scope = 'col';
    head.append(cell);
  }
  const body = result.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const value of row) tr.insertCell().append(value instanceof HTMLElement ? value : String(value ?? '未知'));
  }
  wrap.append(result);
  return wrap;
}
const ratio = (value: number | null) => value === null ? '未知' : (value * 100).toFixed(1) + '%';
const statuses = { active: '进行中', archived: '已归档', merged: '已合并', voided: '已撤销新增' };
const reasonLabels: Record<string, string> = {
  notRecorded: '未记录', notVerified: '未验证', noSavedPlan: '未保存预算',
  noRecordedMinutes: '暂无投入，比例未知', partialHistory: '历史覆盖不完整',
};
function details(title: string, ...children: HTMLElement[]) {
  const box = element('details');
  box.append(element('summary', title), ...children);
  return box;
}

async function mount(root: HTMLElement) {
  const content = root.querySelector<HTMLElement>('[data-content]')!;
  const status = root.querySelector<HTMLElement>('[data-dot-status]')!;
  const bindingHost = root.querySelector<HTMLElement>('[data-dot-binding]')!;
  const host = root.querySelector<HTMLElement>('[data-dot-summary]')!;
  const form = root.querySelector<HTMLFormElement>('form[data-dot-controls]')!;
  const terms = form.elements.namedItem('term') as HTMLSelectElement;
  const target = form.elements.namedItem('target') as HTMLInputElement;
  const bindButton = root.querySelector<HTMLButtonElement>('[data-action=bind]')!;
  const refreshButton = root.querySelector<HTMLButtonElement>('[data-action=refresh]')!;
  const retry = root.querySelector<HTMLButtonElement>('[data-action=retry]')!;
  const exports = root.querySelector<HTMLElement>('[data-dot-export]')!;
  const textarea = root.querySelector<HTMLTextAreaElement>('[data-dot-json]')!;
  const handoff = root.querySelector<HTMLButtonElement>('[data-action=handoff]')!;
  const info = root.querySelector<HTMLElement>('[data-handoff-info]')!;
  const urls = new Set<string>();
  let account = '';
  let ended = false;
  let busy = false;
  let repository: Awaited<ReturnType<typeof openCloudRepository>> | undefined;
  let binding: Binding | null = null;
  let boundObservation: Observation | null = null;
  let bound: DotSnapshot | null = null;
  let current: DotSnapshot | null = null;
  let panel: ReturnType<typeof proposalPanel> | undefined;
  let lastWritesEnabled: boolean | undefined;
  let failedBinding = false;
  let showOriginal = false;
  let termOptions: { id: string; name: string }[] = [];
  const storageKey = () => 'hikari-dot-binding:' + account;
  function saveBinding(id?: string) {
    try { if (id) sessionStorage.setItem(storageKey(), id); else sessionStorage.removeItem(storageKey()); } catch { /* Optional reload recovery. */ }
  }
  function clear(removeBinding: boolean) {
    ended = true;
    repository?.close();
    if (removeBinding && account) saveBinding();
    boundObservation = null;
    binding = bound = current = null;
    textarea.value = '';
    content.replaceChildren();
    root.querySelector('.workbench-strip')?.remove();
    for (const url of urls) URL.revokeObjectURL(url);
    urls.clear();
  }
  const active = async () => !ended && account === await owner();
  function download(name: string, json: string) {
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json;charset=utf-8' }));
    urls.add(url);
    const link = element('a');
    link.href = url;
    link.download = name + '.json';
    link.click();
    window.setTimeout(() => { if (urls.delete(url)) URL.revokeObjectURL(url); }, 30_000);
  }
  function showBinding() {
    bindingHost.replaceChildren();
    if (binding) {
      bindingHost.append(element('p', `原规划基线 ${binding.snapshotId} · 学期 ${binding.termId} · 目标周 ${binding.targetWeek} · 观察于 ${binding.observedAt} · 有效至 ${binding.expiresAt}`));
      if (!bound) bindingHost.append(element('p', '原基线已保留。重新打开页面后，请使用之前下载的原始 JSON。'));
      else if (bound !== current && current) {
        const toggle = element('button', showOriginal ? '查看当前快照' : '查看原规划快照');
        toggle.dataset.action = 'view-original';
        toggle.type = 'button';
        toggle.className = 'study-action';
        toggle.onclick = () => {
          showOriginal = !showOriginal;
          render((showOriginal ? bound : current)!, termOptions);
          showExports();
          showBinding();
          bindingHost.querySelector('button')?.focus();
        };
        bindingHost.append(toggle);
      }
    } else if (failedBinding) bindingHost.append(element('p', '无法验证原规划基线。请使用原始文件核对，或显式开始新规划。'));
    bindButton.textContent = binding || failedBinding ? '开始新规划' : '开始规划';
  }
  const copy = root.querySelector<HTMLButtonElement>('[data-action=copy]')!;
  const saveJson = root.querySelector<HTMLButtonElement>('[data-action=download]')!;
  let serverOffset = 0;
  function updateHandoff() {
    const source = showOriginal ? bound : current;
    handoff.hidden = !source || source !== bound || current?.sync.state !== 'verified';
    const matches = source && (source.termId ?? '') === terms.value && source.targetWeek === target.value;
    handoff.disabled = copy.disabled = saveJson.disabled = busy || !matches;
    textarea.disabled = !matches;
    if (!source) info.textContent = '';
    else if (!matches) info.textContent = '所选学期或目标周与快照不同。请刷新、开始新规划或恢复原选择后导出。';
    else if (!handoff.hidden) info.textContent = '原基线 · ' + source.targetWeek + ' · ' + source.prep.tasks.length +
      ' 项任务 · ' + source.academic.schedule.length + ' 项日程。规划包包含完整快照和提案模板，备注可能含私人信息。';
    else if (bound && current?.sync.state === 'verified') info.textContent = '当前显示最新快照。如需下载原规划包，请先点击「查看原规划快照」。';
    else info.textContent = '';
  }
  form.addEventListener('input', updateHandoff);
  form.addEventListener('change', updateHandoff);
  function showExports() {
    const source = showOriginal ? bound : current;
    updateHandoff();
    textarea.value = source ? dotJson(source) : '';
    exports.hidden = !source;
    if (source) textarea.parentElement!.firstChild!.textContent = source.revision.snapshotId ? '原规划基线 JSON' : '当前快照 JSON';
  }
  function render(snapshot: DotSnapshot, termsAvailable: { id: string; name: string }[]) {
    host.replaceChildren();
    const { prep, academic, study } = snapshot;
    const names = new Map(academic.courses.map(course => [course.subjectId, course.label]));
    const label = (id: string) => Object.hasOwn(academic.courseLabels, id) ? academic.courseLabels[id] : id;
    const byId = new Map(prep.tasks.map(task => [task.id, task]));
    const taskRows = (ids: string[]) => {
      const list = element('ul');
      for (const id of ids) {
        const task = byId.get(id);
        if (!task) continue;
        const row = element('li', `${label(task.courseId)} · ${task.title} · ${task.done ? '已完成' : task.disposition === 'active' ? '未完成' : statuses[task.disposition]} · ${task.originBasis === 'observed' ? '首次观察周' : '原定周'} ${task.originalWeek} · 执行周 ${task.week} · 估时 ${task.estimateMinutes === null ? '未知' : task.estimateMinutes + ' 分钟'}`);
        row.dataset.taskId = id;
        if (task.notes) row.append(details('任务说明', element('p', task.notes)));
        list.append(row);
      }
      if (!list.children.length) list.append(element('li', '无记录'));
      return list;
    };
    const main = element('h3', '本周备考任务');
    host.append(element('p', `${academic.term?.name ?? '学期未记录'} · 本周 ${snapshot.currentWeek} · 目标周 ${snapshot.targetWeek} · ${snapshot.timezone}`),
      element('p', snapshot.sync.confirmedAt ? `云端观察于 ${snapshot.sync.confirmedAt}` : '本地参考数据 · 未经云端验证'),
      main, taskRows(prep.currentTaskIds),
      details('已安排补学（' + prep.scheduledBacklogIds.length + '）', taskRows(prep.scheduledBacklogIds)),
      details('待补学池（' + prep.backlogIds.length + '）', taskRows(prep.backlogIds)),
      details('完整备考路线（' + prep.tasks.length + '）', taskRows(prep.tasks.map(task => task.id))));
    if (prep.sundayPlanningWindow) host.append(element('h3', '周日规划候选'), taskRows(prep.sundayCandidateIds));
    if (snapshot.targetWeek !== snapshot.currentWeek) {
      host.append(element('h3', '目标周已安排任务'),
        taskRows(prep.tasks.filter(task => task.week === snapshot.targetWeek && task.disposition === 'active').map(task => task.id)));
    }
    const studyRows = study.weeks.map(week => [week.week, week.phase, week.available, week.reserve, week.allocatable,
      week.targets?.join(' / ') ?? null, week.actual.join(' / '), week.remainingAvailable, week.schoolRemaining]);
    host.append(element('h3', '学习投入与预算'), element('p', '时间以分钟计。三轨顺序为校内、自主、项目。宽表可左右滚动。'),
      table(['周次','学习阶段','可用','预留','可分配','三轨目标','三轨实际','剩余可用','校内剩余'], studyRows, '每周学习预算'));
    host.append(details('课程投入与权重', table(['周次','课程','实际分钟','实际占比','目标权重','投入差（分钟）'],
      study.weeks.flatMap(week => week.subjects.filter(item => names.has(item.subjectId) || item.minutes > 0)
        .map(item => [week.week,label(item.subjectId),item.minutes,ratio(item.actualShare),ratio(item.targetWeight),
          item.targetDifference?.map(value => value.toFixed(1)).join(' / ') ?? null])), '课程投入与权重')));
    host.append(element('h3', '考试与学业证据'),
      table(['日期','课程','事项','确定性','状态','备考说明'], academic.schedule.map(exam =>
        [exam.day, label(exam.subjectId), exam.title, exam.certainty, exam.status, exam.prepare]), '考试与安排'),
      details('成果与独立验收（' + academic.results.length + '）', table(['日期','课程','范围','量纲','成绩','满分','条件','尝试'],
        academic.results.map(result => [result.day, label(result.subjectId), result.scope, result.metric, result.value,
          result.total, result.condition, result.attempt]), '成果与独立验收')),
      details('已有复盘与反馈', ...academic.reviews.map(review => element('p', Object.values(review).filter(Boolean).join(' · '))),
        ...academic.feedback.filter(record => record.feedback.length).map(record =>
          element('p', `${record.week} · ${label(record.subjectId)} · ${record.feedback.join('、')}`))));
    const materialRows = prep.materials.map(item => {
      const link = element('a', item.name);
      link.href = item.href;
      return [label(item.courseId), item.kind, link];
    });
    host.append(details('备考资料（' + materialRows.length + '）', table(['课程','类型','名称'], materialRows, '备考资料')),
      element('h3', '最近四周执行历史'));
    if (prep.execution) {
      host.append(table(['周次','覆盖','课程','执行项','完成','移出','归档','合并'], prep.execution.flatMap(week =>
        week.courses?.length ? week.courses.map(course => [week.week, week.coverage === 'full' ? '完整' : '部分',
          label(course.courseId), course.total, course.done, course.moved, course.archived, course.merged])
          : [[week.week, week.coverage === 'unknown' ? '未知' : week.coverage === 'partial' ? '部分' : '完整', '全部',
            ...Array(5).fill(week.coverage === 'unknown' ? null : 0)]]), '历史执行'),
        details('近期调整摘要', table(['周次','类型','次数'], (prep.adjustments ?? []).map(row =>
          [row.week,row.action,row.count]), '近期调整摘要')));
      if (snapshot.termId && prep.historyUpper !== null) addHistory(host, snapshot.termId, prep.historyUpper);
    } else host.append(element('p', '历史覆盖未知。'));
    host.append(details('缺失与未知（' + snapshot.missing.length + '）',
      table(['字段','原因'], snapshot.missing.map(item => [item.path, reasonLabels[item.reason] ?? item.reason]), '缺失与未知')));
    terms.replaceChildren(...termsAvailable.map(term => new Option(snapshotText(term.name), term.id)));
    if (snapshot.termId) terms.value = snapshot.termId;
    target.value = snapshot.targetWeek;
    target.min = snapshot.currentWeek;
    form.hidden = false;
    bindButton.disabled = snapshot.sync.state !== 'verified' || !snapshot.termId;
  }

  function addHistory(container: HTMLElement, term: string, upper: number) {
    const more = element('button', '读取历史明细');
    const all = element('button', '下载完整历史 JSON');
    const pageFile = element('button', '下载当前页 JSON');
    const results = element('div');
    const progress = element('p');
    progress.setAttribute('role', 'status');
    let cursor = { seq: 0, itemIndex: 0 };
    let latest: unknown[] = [];
    const box = details('历史明细 · 序号上界 ' + upper, more, all, pageFile, progress, results);
    container.append(box);
    for (const control of [more, all, pageFile]) { control.type = 'button'; control.className = 'study-action'; }
    more.dataset.action = 'history-page'; all.dataset.action = 'history-download'; pageFile.hidden = true;
    async function page(after: typeof cursor) {
      if (!await active()) throw new Error('账号已改变。');
      const { data, error } = await client().rpc('desk_dot_history', {
        term_id: term, upper_seq: upper, after_seq: after.seq, after_item: after.itemIndex,
      });
      if (!await active() || !box.isConnected) throw new Error('历史视图已改变。');
      if (error || data?.upper !== upper || !Array.isArray(data.events) || data.events.length > 100) throw new Error('无法核对历史分页。');
      let last = after;
      const events = (data.events as { seq: number; itemIndex: number; acceptedAt: string; taskId: string | null;
        action: string; reason: string | null }[]).map(event => {
        if (event.seq > upper || event.seq < last.seq || (event.seq === last.seq && event.itemIndex <= last.itemIndex)) {
          throw new Error('历史游标无效。');
        }
        last = { seq: event.seq, itemIndex: event.itemIndex };
        return { ...event, reason: event.reason ? snapshotText(event.reason) : null };
      });
      if (!events.length && data.hasMore) throw new Error('历史分页未前进。');
      if (events.length && (data.cursor?.seq !== last.seq || data.cursor?.itemIndex !== last.itemIndex)) {
        throw new Error('历史下一页游标与结果不一致。');
      }
      return { events, next: last, hasMore: !!data.hasMore };
    }
    more.onclick = async () => {
      more.disabled = true;
      try {
        const result = await page(cursor);
        cursor = result.next;
        latest = result.events;
        results.replaceChildren(table(['时刻','任务','操作','原因'], result.events.map(event =>
          [event.acceptedAt,event.taskId,event.action,event.reason]), '当前历史页'));
        pageFile.hidden = false;
        more.textContent = '读取下一页';
        more.hidden = !result.hasMore;
        progress.textContent = result.hasMore ? '还有历史记录。' : '已达到固定上界。';
      } catch { progress.textContent = '读取历史失败，请重试。'; }
      finally { more.disabled = false; }
    };
    pageFile.onclick = () => { if (!ended) download('dot-history-page', JSON.stringify({ termId: term, upper, events: latest })); };
    all.onclick = async () => {
      all.disabled = true;
      try {
        const pieces = [JSON.stringify({ termId: term, upper }).slice(0, -1) + ',"events":['];
        let position = { seq: 0, itemIndex: 0 };
        const encoder = new TextEncoder();
        let size = encoder.encode(pieces[0]).length + 2;
        let count = 0;
        for (;;) {
          const result = await page(position);
          position = result.next;
          for (const row of result.events) {
            const text = (count++ ? ',' : '') + JSON.stringify(row);
            size += encoder.encode(text).length;
            if (size > 64 * 1024 * 1024) throw new Error('完整历史超过 64 MiB。请使用当前页下载逐页保存。');
            pieces.push(text);
          }
          progress.textContent = `已读取 ${count} 条历史记录…`;
          if (!result.hasMore) break;
        }
        pieces.push(']}');
        download('dot-history', pieces.join(''));
        progress.textContent = `已下载 ${count} 条记录，范围截止至序号 ${upper}。`;
      } catch (error) { progress.textContent = error instanceof Error ? error.message : '下载历史失败。'; }
      finally { all.disabled = false; }
    };
  }

  const labels: Record<VerifiedRead['state'], string> = {
    verified: '已验证云端数据', offline: '离线 · 使用本地投影', failed: '云端读取失败',
    pending: '有待同步修改 · 未验证', conflict: '同步冲突 · 未验证', unavailable: '当前数据库或账户尚未支持 Dot 快照',
    oversize: '业务快照超过 64 MiB。可以单独分页下载历史。',
  };
  async function refresh(start = false) {
    if (ended || busy || !repository) return;
    if (target.value && (!validDay(target.value) || monday(target.value) !== target.value)) {
      status.textContent = '请选择周一作为目标周。';
      return;
    }
    if (start && (binding || failedBinding) && !window.confirm('开始新规划并替换此标签页的绑定？已下载的旧快照仍引用原 ID。')) return;
    busy = true;
    updateHandoff();
    panel?.access(undefined);
    refreshButton.disabled = bindButton.disabled = retry.disabled = true;
    status.textContent = '正在核对云端数据…';
    host.setAttribute('aria-busy', 'true');
    try {
      const read = await repository.verifiedRead(terms.value || null, target.value || null, start);
      if (!await active()) return;
      const sameScope = current && (!terms.value || current.termId === terms.value);
      const observation = read.state === 'verified' ? read.observation as Observation : null;
      if (observation) serverOffset = Date.parse(observation.serverNow) - performance.now();
      showOriginal = false;
      const generated = dotSnapshot(read, terms.value || null, target.value || null);
      current = generated ?? (sameScope && current ? {
        ...current, generatedAt: null, revision: { ...current.revision, snapshotId: null, expiresAt: null },
        sync: { state: read.state, confirmedAt: null, pendingCount: read.pendingCount },
      } : null);
      if (observation?.snapshotId && observation.termId && observation.expiresAt && current) {
        binding = { snapshotId: observation.snapshotId, termId: observation.termId, targetWeek: observation.targetWeek,
          observedAt: new Date(observation.serverNow).toISOString(), expiresAt: new Date(observation.expiresAt).toISOString() };
        bound = current;
        boundObservation = observation;
        failedBinding = false;
        saveBinding(binding.snapshotId);
      }
      if (binding && observation && Date.parse(binding.expiresAt) <= Date.parse(observation.serverNow)) {
        binding = bound = boundObservation = null;
        failedBinding = true;
        saveBinding();
      }
      status.textContent = labels[read.state] + (observation ? ' · ' + current?.sync.confirmedAt : '') +
        (read.pendingCount ? ` · ${read.pendingCount} 项待同步` : '') +
        (read.state !== 'verified' && current ? ' · 以下内容仅供参考' : '');
      retry.hidden = read.state === 'verified';
      if (current) {
        const scope = observation ? observation.rows.filter(row => row.kind === 'terms').map(row =>
          ({ id: row.id, name: (row.payload as { name: string }).name })) :
          read.state !== 'verified' ? read.projection?.academic.terms ?? [] : [];
        if (scope.length) termOptions = scope;
        render(current, termOptions);
      } else host.replaceChildren();
      if (read.state === 'oversize' && read.history) addHistory(host, read.history.termId, read.history.upper);
      showBinding();
      showExports();
      lastWritesEnabled = observation?.dotWritesEnabled;
      panel?.access(lastWritesEnabled);
    } catch (error) {
      if (ended) return;
      if (error instanceof DotBindingLimitError) {
        if (!await active()) return;
        panel?.access(current?.sync.state === 'verified' ? lastWritesEnabled : undefined);
        status.textContent = '已达到 50 条有效规划基线上限。请使用已有基线，或等一条基线到期后再开始新规划。仍可刷新快照。';
        return;
      }
      status.textContent = '读取失败，请重试。';
      retry.hidden = false;
      host.replaceChildren();
      current = null;
      showExports();
    } finally {
      busy = false;
      updateHandoff();
      refreshButton.disabled = retry.disabled = false;
      bindButton.disabled = current?.sync.state !== 'verified' || !current.termId;
      host.removeAttribute('aria-busy');
    }
  }
  handoff.onclick = () => {
    updateHandoff();
    if (ended || busy || handoff.hidden || handoff.disabled || !bound || !binding) return;
    if (Date.parse(binding.expiresAt) <= serverOffset + performance.now()) {
      info.textContent = '按上次云端时间估算，原基线已过期。请刷新核对后开始新规划。';
      return;
    }
    const json = planningFile(bound);
    download('dot-plan-' + bound.targetWeek + '-' + binding.snapshotId.slice(0,8), json);
    info.textContent = '已生成 ' + new Blob([json]).size.toLocaleString() + ' 字节的原基线规划包。分享前请核对私人信息。';
  };
  form.onsubmit = event => { event.preventDefault(); void refresh(); };
  bindButton.onclick = () => void refresh(true);
  retry.onclick = () => void refresh();
  copy.onclick = async () => {
    updateHandoff();
    if (copy.disabled) return;
    if (!textarea.value || ended) return;
    try { await navigator.clipboard.writeText(textarea.value); if (!ended) status.textContent = '已复制快照 JSON。'; }
    catch { if (!ended) { textarea.focus(); textarea.select(); status.textContent = '无法访问剪贴板，已选中文本，可手动复制。'; } }
  };
  saveJson.onclick = () => {
    updateHandoff();
    if (saveJson.disabled) return;
    if (textarea.value && !ended) download('dot-workspace', textarea.value);
  };
  try {
    await prepareDesk(root, content);
    account = await owner();
    client().auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT' || session?.user.id !== account) clear(true);
    });
    window.addEventListener('pagehide', () => clear(false));
    window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
    window.addEventListener('online', () => { if (!ended && !busy) void refresh(); });
    repository = await openCloudRepository();
    panel = proposalPanel(root, repository.dot, () => failedBinding ? false : binding ?? undefined, () => boundObservation, () => refresh(), () => current);
    let id: string | null = null;
    try { id = sessionStorage.getItem(storageKey()); } catch { /* Snapshot binding remains in memory. */ }
    if (id) {
      const { data, error } = await client().rpc('desk_dot_binding', { snapshot_id: id });
      if (!await active()) return;
      binding = !error && data?.snapshotId === id ? data as Binding : null;
      failedBinding = !binding;
      if (!error && !binding) saveBinding();
    }
    await refresh();
  } catch (error) {
    if (!ended) {
      status.textContent = error instanceof LegacyFenceError ? error.message : '无法打开学习快照。请检查登录与网络。';
      retry.hidden = !repository;
    }
  }
}
