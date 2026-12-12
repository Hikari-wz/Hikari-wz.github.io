import type { CloudRepository } from '../desk/repository.ts';
import { equal, materialize } from '../desk/entities.ts';
import { redactDotValue, type Binding, type DotSnapshot, type Observation } from './snapshot.ts';
import type { DotCommand } from './commands.ts';
import { DOT_PROPOSAL_MAX_BYTES, simulateDotProposal, validateProposalEnvelope, needsPrivateReview, type ProposalPreview } from './proposal.ts';

const statuses: Record<string,string> = { pending: '待审核', rejected: '已拒绝', applied: '已执行', undone: '已撤销' };
const actions = { reschedule:'改期', create:'新增', edit:'编辑', merge:'合并', archive:'归档', reorder:'排序' };
function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}
function fields(label: string, value: unknown) {
  const details = el('details');
  details.append(el('summary', label), el('pre', JSON.stringify(value,null,2)));
  return details;
}
const privateWarning = '摘要、理由、标题或备注含省略内容，或提案与预览不一致，无法核对原文。若原标题或备注已省略，请先在备考中心核对并手动修改，再重新规划。';
const incompleteWarning = '预览数据不完整，无法核对调整。请重新读取提案或重新规划。';
function showPreview(preview: ProposalPreview, snapshot: DotSnapshot | null, recorded?: Record<string, number>) {
  // Older responses may lack lists used by this renderer. Keep rejection available.
  if (!Array.isArray(preview?.items) || !preview.items.length ||
      !preview.items.every(item => [item?.before, item?.after].every(tasks =>
        Array.isArray(tasks) && tasks.every(task => typeof task?.id === 'string' && typeof task.title === 'string'))) ||
      !Array.isArray(preview.load) || !preview.load.every(week => week?.before && week.after &&
        Array.isArray(week.courses) && week.courses.every(course => course?.before && course.after &&
          Array.isArray(course.tradeoffTaskIds))) ||
      !Array.isArray(preview.risks) || !Array.isArray(preview.unknowns) || !Array.isArray(preview.groupOrders)) return null;
  const box = el('div');
  box.append(el('h3', preview.summary), el('p', '影响 ' + preview.affectedTaskCount + ' 项，保留 ' + preview.unchangedTaskCount + ' 项。'));
  const items = el('ol');
  const titles = new Map(preview.items.flatMap(entry => entry.after).map(task => [task.id,task.title]));
  for (const item of preview.items) {
    const row = el('li');
    row.append(el('strong', actions[item.action] + ' · ' + item.courseId), el('p', '理由 · ' + item.reason));
    const originals = new Map(item.before.map(task => [task.id, task]));
    for (const task of item.after) {
      const old = originals.get(task.id);
      const heading = el('p');
      heading.append(el('bdi', old?.title ?? task.title), el('small', ' · ' + task.week + ' · ' + task.id));
      row.append(heading);
      if (old && old.title !== task.title) row.append(el('p', '新标题 · ' + task.title));
      if ((old?.notes ?? '') !== (task.notes ?? '')) {
        row.append(el('p', '原备注 · ' + (old?.notes || '无')), el('p', '新备注 · ' + (task.notes || '无')));
      }
      if (!old || old.estimateMinutes !== task.estimateMinutes) {
        const minutes = (n?: number) => n == null ? '未估' : n + ' 分钟';
        row.append(el('p', '估时 · ' + (old ? minutes(old.estimateMinutes) + ' → ' : '') + minutes(task.estimateMinutes)));
      }

      if (old && old.position !== task.position) row.append(el('p', '排序值 · ' + old.position + ' → ' + task.position));
    }
    if (item.action === 'merge') {
      const id = item.targetTaskId!;
      const title = titles.get(id);
      const currentTitle = snapshot?.termId === preview.termId
        ? snapshot.prep.tasks.find(task => task.id === id && task.courseId === item.courseId)?.title : null;
      const label = title || (currentTitle ? '当前快照标题「' + currentTitle + '」' : '');
      row.append(el('p', '并入 ' + (label ? label + ' · ' : '') + id + '，来源退出待办，备注和估时不会自动合并。'));
    }
    if (item.action === 'archive') row.append(el('p', '归档后退出待办，保留历史。'));
    if (item.classification) row.append(el('p',(item.classification === 'carryover' ? '结转' : '延期') +
      ' · ' + item.fromWeek + ' → ' + item.toWeek + ' · 生效周 ' + item.effectiveWeek));
    row.append(fields('调整前后', {调整前:item.before, 调整后:item.after}));
    items.append(row);
  }
  box.append(items);
  box.append(el('h4','原规划快照的负荷与预算'));
  for (const week of preview.load) {
    if (recorded?.[week.week] != null) box.append(el('p', week.week + ' · 读取详情时校内已记 ' + recorded[week.week] + ' 分钟'));
    const load = el('details');
    load.append(el('summary','各课程估时与预算'));
    for (const course of week.courses) {
      load.append(el('p',course.courseId + ' · 待办估时 ' + course.before.estimatedMinutes + ' → ' +
        course.after.estimatedMinutes + ' 分钟 · 未估 ' + course.after.unestimatedCount + ' 项 · 分配 ' +
        (course.courseBudget ?? '未知') + ' 分钟 · 剩余 ' + (course.courseRemaining ?? '未知') + ' 分钟'));
      if (course.tradeoffTaskIds.length) load.append(el('p','需取舍任务 ' + course.tradeoffTaskIds.join('、')));
    }
    box.append(el('p', week.week + ' · 待执行估时 ' + week.before.estimatedMinutes + ' → ' + week.after.estimatedMinutes +
      ' 分钟 · 缺估时 ' + week.after.unestimatedCount + ' 项 · 校内剩余 ' + (week.schoolRemaining ?? '未知') + ' 分钟'),load);
  }
  for (const note of [...preview.risks,...preview.unknowns]) box.append(el('p',note));
  if (preview.groupOrders.length) box.append(fields('调整前后组内顺序',preview.groupOrders));
  return box;
}
export function proposalPanel(root: HTMLElement, dot: CloudRepository['dot'],
  binding: () => Binding | false | undefined, observation: () => Observation | null, refresh: () => Promise<void>, current: () => DotSnapshot | null) {
  const find = <T extends HTMLElement>(selector:string) => root.querySelector<T>(selector)!;
  const state = find('[data-plan-state]');
  const controls = find<HTMLFieldSetElement>('[data-plan-controls]');
  const raw = find<HTMLTextAreaElement>('[data-proposal-input]');
  const file = find<HTMLInputElement>('[data-proposal-file]');
  const preview = find('[data-proposal-preview]');
  const history = find('[data-proposal-list]');
  const detail = find('[data-proposal-detail]');
  const feedback = find('[data-delivery-state]');
  const listButton = find<HTMLButtonElement>('[data-action=list-proposals]');
  const previewButton = find<HTMLButtonElement>('[data-action=preview-proposal]');
  const recover = find<HTMLButtonElement>('[data-action=recover-dot]');
  let enabled: boolean | undefined;
  let busy = false;
  let revision = 0;
  let actionSeq = 0;
  let pendingSeq = 0;
  const bound = () => root.contains(raw);
  async function syncPending(showFeedback: boolean, expectedAction = actionSeq, expectedRevision = revision) {
    const token = ++pendingSeq;
    const entry = await dot.pending();
    if (token !== pendingSeq || expectedRevision !== revision || expectedAction !== actionSeq || !bound()) return;
    recover.hidden = !entry;
    if (showFeedback && entry) {
      feedback.textContent = (entry.receipt ? '服务器已提交，待复读' : '提交结果待查询') + ' · ' + entry.command.type + ' · ' + entry.id;
    }
  }
  async function run(task: () => Promise<void>) {
    if (busy || !bound()) return;
    const seq = ++actionSeq;
    const epoch = revision;
    busy = true;
    controls.setAttribute('aria-busy','true');
    detail.setAttribute('aria-busy','true');
    let failure: unknown;
    try { await task(); }
    catch (error) { failure = error; }
    finally {
      busy = false;
      controls.removeAttribute('aria-busy');
      detail.removeAttribute('aria-busy');
    }
    if (failure !== undefined && seq === actionSeq && epoch === revision && bound()) {
      feedback.textContent = failure instanceof Error ? failure.message : '读取失败，请重试。';
      void syncPending(false, seq, epoch).catch(() => {});
    }
  }
  function button(label:string, action:string, task:()=>Promise<void>) {
    const node = el('button',label);
    node.type = 'button'; node.className = 'study-action'; node.dataset.action = action;
    node.onclick = () => void run(task);
    return node;
  }
  async function submit(command: DotCommand) {
    if (!enabled) throw new Error('请先刷新并确认云端写入状态。');
    const result = await dot.submit(command);
    await confirmed(result);
  }
  async function confirmed({receipt, detail:record}: Awaited<ReturnType<typeof dot.submit>>) {
    if (!bound()) return;
    await refresh();
    if (!bound()) return;
    actionSeq++;
    pendingSeq++;
    feedback.textContent = '已核对云端回执 ' + receipt.operationId + ' · ' + statuses[receipt.status] + ' · ' + receipt.acceptedAt;
    recover.hidden = true;
    renderDetail(record);
    await list();
  }
  function renderDetail(record: Awaited<ReturnType<typeof dot.read>>) {
    const changes = showPreview(record.preview, current(), record.liveRecordedSchoolMinutes);
    detail.replaceChildren(el('h3',record.summary),el('p',statuses[record.status] + ' · ' + record.proposalId + ' · 版本 ' + record.version),
      el('p','原观察 ' + record.snapshotObservedAt + ' · 目标周 ' + record.targetWeek + (record.crossWeek ? ' · 已跨周复核' : '')),
      changes ?? el('p', incompleteWarning),fields('当前投入与审计记录',{
        创建账户:record.createdBy, 决定账户:record.decidedBy, 决定时间:record.decisionAt, 决定理由:record.decisionReason,
        执行时间:record.executedAt, 撤销理由:record.undoReason, 学习分钟:record.liveRecordedSchoolMinutes,
        执行回执:record.appliedResult, 撤销回执:record.undoneResult, 当前版本:record.currentTaskVersions,
      }));
    if (record.stale) {
      detail.append(el('p','规划依据已改变，请刷新并新建提案。'), fields('冲突字段',record.conflicts));
    }
    if (!enabled || !record.dotWritesEnabled) return;
    const ids = { proposalId: record.proposalId as string, expectedVersion: record.version as number };
    if (changes && record.status === 'pending' && !record.stale) {
      if (needsPrivateReview(record.request, record.preview)) detail.append(el('p', privateWarning));
      else detail.append(button('批准并执行整批调整','apply-proposal',async () => {
        if (confirm('确认批准并执行这份提案的全部任务调整？')) await submit({type:'apply',...ids});
      }));
    }
    if (record.status !== 'pending' && !(record.status === 'applied' && record.isLatestApplied)) return;
    const reason = el('input');
    reason.maxLength = 500;
    const label = el('label', record.status === 'pending' ? '拒绝理由' : '撤销理由');
    label.className = 'study-field'; label.append(reason); detail.append(label);
    function justification() {
      if (!reason.value.trim()) { reason.focus(); throw new Error('请填写理由。'); }
      return reason.value.trim();
    }
    if (record.status === 'pending') {
      detail.append(button('拒绝提案','reject-proposal',async () => submit({type:'reject',...ids,reason:justification()})));
    } else {
      const target = el('div');
      detail.append(button('预览撤销','preview-undo',async () => {
        const epoch = revision;
        const plan = await dot.read('desk_dot_undo_preview',{proposal_id:ids.proposalId});
        if (epoch !== revision || !bound() || !target.isConnected) return;
        target.replaceChildren(fields(plan.canUndo ? '将恢复的字段' : '无法安全撤销',plan.canUndo ? plan.items : plan.conflicts));
        (target.firstChild as HTMLDetailsElement).open = true;
        if (plan.canUndo) target.append(button('确认整批撤销','undo-proposal',async () =>
          submit({type:'undo',...ids,reason:justification()})));
      }),target);
    }
  }
  async function list(cursor: number | null = null) {
    if (enabled === undefined) return;
    const epoch = revision;
    const page = await dot.read('desk_dot_proposals',{before_seq:cursor,page_size:20});
    if (epoch !== revision || !bound()) return;
    if (!cursor) history.replaceChildren();
    history.querySelector('[data-action=more-proposals]')?.remove();
    const rows = el('ul');
    for (const row of page.proposals) {
      const li = el('li');
      li.append(button(statuses[row.status] + ' · ' + row.summary,'open-proposal',async () => {
        detail.replaceChildren();
        const record = await dot.read('desk_dot_proposal',{proposal_id:row.proposalId});
        if (epoch === revision && bound() && record) renderDetail(record);
      }));
      rows.append(li);
    }
    history.append(rows.children.length ? rows : el('p','暂无云端提案。'));
    if (page.hasMore) history.append(button('下一页','more-proposals',() => list(page.nextBeforeSeq)));
  }
  find('[data-action=proposal-template]').onclick = () => {
    const original = binding();
    if (!original) { state.textContent = '请先在学习快照中开始规划，再生成模板。'; return; }
    if (raw.value.trim() && !confirm('替换当前提案草稿？')) return;
    raw.value = JSON.stringify({schemaVersion:1, proposalId:crypto.randomUUID(),termId:original.termId,
      targetWeek:original.targetWeek,snapshotId:original.snapshotId,summary:'',operations:[]},null,2);
    preview.replaceChildren();
    raw.focus();
  };
  raw.oninput = () => preview.replaceChildren();
  file.onchange = () => {
    if (!bound()) return;
    if (busy) {
      file.value = '';
      feedback.textContent = '当前操作尚未完成，请稍后重新选择文件。';
      return;
    }
    void run(async () => {
      const blob = file.files?.[0];
      if (!blob) return;
      previewButton.disabled = true;
      try {
        preview.replaceChildren();
        if (blob.size > DOT_PROPOSAL_MAX_BYTES) throw new Error('文件超过 256 KiB。');
        let decoded: string;
        try {
          decoded = new TextDecoder('utf-8', { fatal: true }).decode(await blob.arrayBuffer());
        } catch {
          throw new Error('文件不是有效的 UTF-8 编码，请检查后重新选择。');
        }
        raw.value = decoded;
        raw.focus();
      } finally {
        file.value = '';
        previewButton.disabled = false;
      }
    });
  };
  previewButton.onclick = () => void run(async () => {
    const input = raw.value;
    preview.replaceChildren();
    const parsed = validateProposalEnvelope(input);
    if (!parsed.ok) { preview.append(el('pre',parsed.issues.map(i => i.path + ' · ' + i.message).join('\n'))); return; }
    const original = binding();
    if (original === false || (original && original.snapshotId !== parsed.proposal.snapshotId)) throw new Error('提案与当前绑定的原始 snapshotId 不一致。');
    const epoch = revision;
    const result = await dot.read('desk_dot_preview',{proposal_json:input});
    if (epoch !== revision || input !== raw.value) return;
    if (!result.ok) { preview.append(el('pre',JSON.stringify(result.conflicts,null,2))); return; }
    const source = observation();
    if (source?.snapshotId && source.termId) {
      const simulation = simulateDotProposal(parsed.proposal, materialize(source.rows), {
        snapshotId:source.snapshotId, termId:source.termId, targetWeek:source.targetWeek,
        currentWeek:source.week, timezone:source.timezone, asOfMs:Date.parse(source.serverNow),
      });
      if (!simulation.ok) throw new Error(simulation.issues.map(i => i.path + ' · ' + i.message).join('\n'));
      const effectsById = (effects: typeof simulation.effects) =>
        Object.fromEntries(redactDotValue(effects).tasks.map(task => [task.id,task]));
      if (!equal(effectsById(simulation.effects),effectsById(result.effects))) throw new Error('原快照模拟与云端业务差异不一致，请重新规划。');
    }
    const changes = showPreview(result.preview, current());
    if (!changes) { preview.append(el('p', incompleteWarning)); return; }
    preview.append(changes);
    if (needsPrivateReview(parsed.proposal, result.preview)) {
      preview.append(el('p', privateWarning + ' 此案不可保存。'));
      return;
    }
    if (enabled && result.dotWritesEnabled) preview.append(button('保存为云端待审核提案','save-proposal',async () => {
      if (epoch !== revision || input !== raw.value) throw new Error('输入或观察已改变，请重新预览。');
      await submit({type:'save',proposalJson:input,expectedEffects:result.effects});
    }));
  });
  listButton.onclick = () => void run(() => list());
  recover.onclick = () => void run(async () => confirmed(await dot.recover()));
  return {
    access(value: boolean | undefined) {
      enabled = value; revision++; actionSeq++;
      controls.hidden = value !== true;
      listButton.hidden = value === undefined;
      preview.replaceChildren(); history.replaceChildren(); detail.replaceChildren();
      state.textContent = value === true ? '请本人审核。共用登录会话具备相同权限，请勿向助手提供账号或会话。保存不会改动任务，批准时整批执行。' :
        value === false ? '提案写入已暂停，可读取操作历史。' : '当前云端状态尚未确认或数据库尚未支持提案。';
      void syncPending(true, actionSeq, revision).catch(() => {});
    },
  };
}
