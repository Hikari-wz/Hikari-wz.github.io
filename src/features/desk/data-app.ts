import { settle } from '../academic/review.ts';
import { cloudEnabled, client, owner } from './client.ts';
import { createTimerBar } from './timer-bar.ts';
import { prepareDesk } from './ui.ts';
import { legacyRaw, mergePreview, type Preview } from './migration.ts';
import { importBackup, backupLimit } from '../study/storage.ts';
import { materialize, keyOf, type Entity } from './entities.ts';
import { openCloudRepository, discardPending, commandBackup, outboxBackup, pendingBackup, projected, type SyncState } from './repository.ts';
import type { DeskData } from '../academic/model.ts';
import type { Session, Timer } from '../study/model.ts';
import type { Cache } from './cache.ts';

const root = document.querySelector<HTMLElement>('#desk-data')!;
const content = root.querySelector<HTMLElement>('[data-content]')!;
const message = root.querySelector<HTMLElement>('[data-message]')!;

function setMessage(text: string, error = false) {
  message.textContent = text;
  message.toggleAttribute('data-error', error);
}
function download(value: unknown, label: string) {
  const blob = new Blob([JSON.stringify(value)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a'); link.href = url;
  link.download = 'hikari-' + label + '-' + new Date().toISOString().slice(0, 10) + (label === 'outbox' ? '-' + crypto.randomUUID() : '') + '.json'; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return blob.size;
}
async function digest(value: unknown) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value))))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
}
root.querySelector('[data-raw]')!.addEventListener('click', async () => {
  try {
    const bytes = download(await legacyRaw(), 'legacy-raw');
    root.querySelector('[data-raw-status]')!.textContent = bytes > backupLimit
      ? '原始备份已生成。注意，文件超过 64 MiB，无法从本页导入。请确认下载完成并保留原数据。'
      : '原始备份已生成，请确认文件已保存。';
  }
  catch (error) { root.querySelector('[data-raw-status]')!.textContent = String(error); }
});
if (!cloudEnabled) {
  const notice = document.createElement('p');
  notice.className = 'study-callout';
  notice.textContent = '当前构建未启用云端模式。原有业务数据仍在原浏览器保存；下方「原浏览器旧数据」导出入口可用。';
  content.replaceChildren(notice);
} else {
  const attentionBanner = root.querySelector<HTMLElement>('[data-attention-banner]')!;
  const cloudExportBtn = root.querySelector<HTMLButtonElement>('[data-cloud-export]')!;
  const outboxBtn = root.querySelector<HTMLButtonElement>('[data-outbox]')!;
  window.addEventListener('desk-sync', event => {
    const state = (event as CustomEvent<{ state?: SyncState }>).detail?.state;
    if (!state) return;
    const attention = state !== 'synced';
    root.toggleAttribute('data-sync-attention', attention);
    attentionBanner.hidden = !attention;
    cloudExportBtn.classList.toggle('primary', !attention);
    outboxBtn.classList.toggle('primary', attention);
  });

  try {
    await prepareDesk(root, content);
    const repository = await openCloudRepository();
    const timerBar = createTimerBar(root, content, { repository: () => repository });
    let source: DeskData | undefined;
    let sourceDeleted: Entity[] = [];
    let cloud: DeskData;
    let deleted = new Set<string>();
    let choices: Record<string, 'cloud' | 'source' | 'both'> = {};
    let preview: Preview;
    let rolling = false;
    const recovery = document.createElement('div');
    recovery.className = 'study-actions';
    const area = root.querySelector<HTMLElement>('[data-preview]')!;
    const sourceInput = root.querySelector<HTMLInputElement>('[data-source]')!;

    async function fresh() {
      const cache = await pendingBackup();
      const commands = await commandBackup();
      if (cache.pending.length || commands.pending.length) throw new Error('请先同步或处理当前待同步操作，再预览迁移。');
      rolling = await repository.prepProtocol() === 2;
      const { data, error } = await client().rpc('desk_snapshot');
      if (error) throw error;
      const rows = data as Entity[];
      cloud = materialize(rows);
      settle(cloud, Date.now());
      deleted = new Set(rows.filter(row => row.deleted).map(keyOf));
    }
    function renderPreview() {
      preview = mergePreview(cloud, source!, deleted, choices, sourceDeleted, rolling);
      area.replaceChildren();
      const title = document.createElement('h3');
      title.className = 'data-preview-title';
      title.textContent = '合并预览';
      area.append(title);

      const summary = document.createElement('p');
      summary.className = 'data-preview-summary';
      summary.textContent = `新增 ${preview.added} 项，确认删除 ${preview.removed} 项，重复 ${preview.duplicates} 项，未解决冲突 ${preview.conflicts.length} 项，无法识别 0 项。学习记录 ${preview.before.count} → ${preview.after.count} 条，时长 ${preview.before.minutes} → ${preview.after.minutes} 分钟。`;
      area.append(summary);

      if (Object.keys(choices).length) {
        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'study-action';
        reset.textContent = '重置冲突选择';
        reset.addEventListener('click', () => { choices = {}; renderPreview(); });
        area.append(reset);
      }
      for (const conflict of preview.conflicts) {
        const detail = document.createElement('details');
        detail.className = 'data-conflict';
        const heading = document.createElement('summary'); heading.textContent = conflict.key + '：' + conflict.reason;
        detail.append(heading);
        const values = document.createElement('pre');
        values.textContent = JSON.stringify({ 云端: conflict.cloud, 来源: conflict.source }, null, 2); detail.append(values);
        if (conflict.key !== '@references') {
          const select = document.createElement('select'); select.setAttribute('aria-label', conflict.key + ' 冲突选择');
          const options = [['', '请选择'], ['cloud', '保留云端 / 跳过来源']];
          if (!conflict.keepCloudOnly && !deleted.has(conflict.key)) options.push(['source', '使用来源值']);
          if (conflict.key.startsWith('sessions/') && conflict.source !== null && !deleted.has(conflict.key)) options.push(['both', '保留两条学习记录']);
          for (const [value, text] of options) { const option = document.createElement('option'); option.value = value; option.textContent = text; select.append(option); }
          select.addEventListener('change', () => { choices[conflict.key] = select.value as 'cloud' | 'source' | 'both'; renderPreview(); });
          detail.append(select);
        }
        area.append(detail);
      }

      const note = document.createElement('p');
      note.className = 'data-preview-note';
      note.textContent = preview.conflicts.length
        ? '确认合并前，请先展开并逐项选择以上冲突的处理方式。'
        : '对象：当前账户的云端数据。确认后将按以上预览写入本次改动；如需放弃导入，请点击「取消预览」。';
      area.append(note);

      const actionRow = document.createElement('div');
      actionRow.className = 'study-actions';
      const confirmButton = document.createElement('button');
      confirmButton.type = 'button';
      confirmButton.className = 'study-action primary';
      confirmButton.textContent = '确认合并到云端';
      confirmButton.disabled = !!preview.conflicts.length;
      confirmButton.addEventListener('click', () => void run(async () => {
        const expected = structuredClone(cloud);
        const approved = structuredClone(preview.data);
        await repository.merge(expected, approved, preview.tombstones, rolling);
        const cache = await pendingBackup();
        if (cache.pending.length || (await commandBackup()).pending.length) throw new Error('合并已保存在待同步队列，尚未确认云端成功。可在网络恢复后重试。');
        const result = await repository.read();
        timerBar.sync(result);
        setMessage(`云端确认：${result.sessions.length} 条学习记录，共 ${result.sessions.reduce((n, row) => n + row.minutes, 0)} 分钟。请核对各来源并保留原始备份。`);
        source = undefined; sourceDeleted = []; choices = {}; area.replaceChildren();
      }));

      const cancelButton = document.createElement('button');
      cancelButton.type = 'button';
      cancelButton.className = 'study-action';
      cancelButton.textContent = '取消预览';
      cancelButton.addEventListener('click', () => {
        source = undefined; sourceDeleted = []; choices = {};
        area.replaceChildren();
        setMessage('已取消本次合并预览，云端与本地数据未作任何改动。');
        sourceInput.focus();
      });

      actionRow.append(confirmButton, cancelButton);
      area.append(actionRow);
    }
    async function run(action: () => Promise<void>) {
      const controls = [...content.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>('button,input,select')];
      const previous = controls.map(control => control.disabled);
      controls.forEach(control => { control.disabled = true; });
      try { await action(); } catch (error) { setMessage(error instanceof Error ? error.message : String(error), true); }
      finally { controls.forEach((control, index) => { control.disabled = previous[index]; }); }
    }
    function showTimerRecovery(cache: Cache) {
      if (!rolling) return false;
      const original = cache.rows.find(row => row.kind === 'timer' && row.id === 'current' && !row.deleted);
      const timer = original?.payload as Timer | null | undefined;
      if (!timer || !original) return false;
      const mixed = cache.pending.find(operation => operation.changes.some(row => row.kind === 'prepTasks') &&
        operation.changes.some(row => row.kind === 'timer' && row.id === 'current' &&
          !row.deleted && row.payload === null && row.expected === original.version) &&
        operation.changes.some(row => row.kind === 'sessions' && row.id === timer.id && !row.deleted && row.expected === null));
      const session = mixed?.changes.find(row => row.kind === 'sessions' && row.id === timer.id)?.payload as Session | undefined;
      if (!mixed || !session || session.id !== timer.id) return false;
      const selections = mixed.changes.flatMap(row => row.kind === 'prepTasks' && !row.deleted &&
        Number.isSafeInteger(row.expected) && (row.payload as { done?: boolean })?.done === true
        ? [{ id: row.id, expected: row.expected! }] : []);
      const copy = document.createElement('p');
      copy.textContent = `恢复计时预览 · ${session.day} · ${cloud.subjects.find(subject => subject.id === session.subjectId)?.name ?? session.subjectId} · ${session.minutes} 分钟 · 勾选 ${selections.length} 项。云端会核对原计时及已有记录，略过失效任务。`;
      const save = document.createElement('button');
      save.type = 'button';
      save.className = 'study-action primary';
      save.textContent = '确认恢复计时';
      const remaining = document.createElement('button');
      remaining.type = 'button';
      remaining.className = 'study-action';
      remaining.textContent = '查看队列中的其他业务记录';
      remaining.hidden = true;
      remaining.addEventListener('click', () => void run(async () => {
        await fresh();
        choices = {};
        renderPreview();
      }));
      save.addEventListener('click', () => void run(async () => {
        const recovered = await repository.recoverTimer(session, timer, original.version, selections);
        if (recovered.outcome !== 'confirmed') throw new Error('恢复请求已保留，尚未确认云端结果。');
        const skipped = recovered.skipped?.map(task => task.id + '（' + task.reason + '）') ?? [];
        setMessage('云端已确认学习记录。' + (skipped.length ? '已略过任务：' + skipped.join('、') : ''));
        timerBar.sync(recovered.data);
        if (cache.pending.length > 1) {
          save.remove();
          remaining.hidden = false;
        } else {
          recovery.replaceChildren();
          area.replaceChildren();
        }
      }));
      recovery.replaceChildren(copy, save, remaining);
      area.replaceChildren(recovery);
      return true;
    }
    async function showCommandRecovery(input: unknown) {
      const { legacy, commands } = await repository.previewOutbox(input);
      const title = document.createElement('h3');
      title.textContent = '待同步请求恢复预览';
      const note = document.createElement('p');
      note.textContent = '核对后可按原标识和版本提交。已提交的请求会核对回执，版本冲突或失效请求会留在队列中。';
      const requests = document.createElement('ol');
      for (const operation of [...legacy, ...commands]) {
        const row = document.createElement('li');
        const detail = document.createElement('details');
        const summary = document.createElement('summary');
        const step = 'command' in operation && typeof operation.command === 'object'
          ? operation.command as { type: string } : undefined;
        const labels: Record<string, string> = { timerFinish: '计时结算', manual: '备考修改', import: '备考任务导入', restore: '备份合并' };
        summary.textContent = `${step ? labels[step.type] : '前序 Study 请求'} · ${operation.id}`;
        const values = document.createElement('pre');
        detail.addEventListener('toggle', () => {
          if (detail.open && !values.textContent) values.textContent = JSON.stringify(operation, null, 2);
        });
        detail.append(summary, values);
        row.append(detail);
        requests.append(row);
      }
      const confirm = document.createElement('button');
      confirm.type = 'button'; confirm.className = 'study-action primary';
      confirm.textContent = '确认恢复待同步请求';
      confirm.addEventListener('click', () => void run(async () => {
        const result = await repository.restoreOutbox(input);
        area.replaceChildren();
        setMessage(result.conflict
          ? `已保留 ${result.pending} 项待同步请求。云端报告冲突。${result.conflict}`
          : result.pending ? `已保留 ${result.pending} 项待同步请求，等待云端确认。`
            : '云端已确认全部待同步请求。相同标识的重试使用原回执。', !!result.conflict);
        timerBar.sync(await repository.read());
      }));
      area.replaceChildren(title, note, requests, confirm);
      setMessage('已核对文件账号和请求顺序。请查看预览后确认。');
    }
    sourceInput.addEventListener('change', event => void run(async () => {
      source = undefined; sourceDeleted = []; area.replaceChildren();
      const input = event.target as HTMLInputElement;
      const file = input.files?.[0]; input.value = ''; if (!file) return;
      if (file.size > backupLimit) throw new Error('文件超过 64 MiB。');
      const text = await file.text(); const parsed = JSON.parse(text);
      let sourceQueue: Cache | undefined;
      if (parsed.format === 'hikari-legacy-raw') {
        const entry = parsed.entries?.find((item: { key: string }) => item.key === 'current');
        if (!entry) throw new Error('原始备份缺少 current 记录；请保留文件以便人工恢复。');
        source = importBackup(JSON.stringify({ ...entry.value, exportedAt: parsed.exportedAt }));
      } else if (parsed.format === 'hikari-desk-cloud' && parsed.version === 1 && parsed.schema === 1) {
        if (await digest(parsed.rows) !== parsed.sha256) throw new Error('云端备份校验和不一致。');
        source = materialize(parsed.rows);
        sourceDeleted = (parsed.rows as Entity[]).filter(row => row.deleted);
      } else if (parsed.format === 'hikari-desk-cloud' && parsed.version === 1 && parsed.schema === 2) {
        if (!Array.isArray(parsed.businessRows) || await digest(parsed.businessRows) !== parsed.sha256) {
          throw new Error('云端业务备份校验和不一致。');
        }
        source = materialize(parsed.businessRows);
        sourceDeleted = (parsed.businessRows as Entity[]).filter(row => row.deleted);
      } else if (parsed.format === 'hikari-desk-outbox' && parsed.version === 2) {
        await showCommandRecovery(parsed);
        return;
      } else if (parsed.format === 'hikari-desk-outbox' && parsed.version === 1 && !Object.hasOwn(parsed, 'commands')) {
        // Queue backup contains optimistic local values, never writes queued RPCs directly.
        const rows = projected(parsed.cache);
        sourceQueue = parsed.cache as Cache;
        source = materialize(rows); sourceDeleted = rows.filter(row => row.deleted);
      } else source = importBackup(text);
      await repository.read(); await fresh(); choices = {};
      if (sourceQueue && showTimerRecovery(sourceQueue)) {
        setMessage('已读取旧队列的计时结算。请核对原记录和预览。');
        return;
      }
      renderPreview();
      setMessage('已验证来源格式和关联。请核对预览后确认。');
    }));
    cloudExportBtn.addEventListener('click', () => void run(async () => {
      await owner(); const { data, error } = await client().rpc('desk_snapshot'); if (error) throw error;
      materialize(data as Entity[]);
      const v2 = await repository.prepProtocol() === 2;
      const bytes = download({ format: 'hikari-desk-cloud', version: 1, schema: v2 ? 2 : 1, exportedAt: new Date().toISOString(),
        ...(v2 ? { businessRows: data } : { rows: data }), sha256: await digest(data) }, 'cloud-backup');
      if (bytes > backupLimit) return setMessage('已生成云端快照。注意，文件超过 64 MiB，无法从本页导入。请确认下载完成并保留原数据。');
      setMessage('云端业务备份已生成（含备考任务、资料元数据和删除墓碑）。资料文件本体请在备考资料视图逐项下载归档；待同步修改请另行导出队列。');
    }));
    const outbox = async (discard: boolean) => {
      const backup = await outboxBackup();
      const { accountId, cache, commands } = backup;
      const bytes = download({ format: 'hikari-desk-outbox', version: commands.pending.length ? 2 : 1, exportedAt: new Date().toISOString(),
        cache, ...(commands.pending.length ? { accountId, commands: { pending: commands.pending } } : {}) }, 'outbox');
      if (bytes > backupLimit) {
        const warning = '已生成队列备份。注意，文件超过 64 MiB，无法从本页导入。';
        if (discard) throw new Error(warning + '已阻止放弃操作，已保留本机队列，请勿清理浏览器数据。');
        setMessage(warning + '请确认下载完成并保留原数据。');
        return;
      }
      return backup;
    };
    outboxBtn.addEventListener('click', () => void run(async () => {
      if (!await outbox(false)) return;
      setMessage('已导出当前账号在本设备的缓存与待同步队列。请妥善保存，以便核对或作为来源文件导入。');
    }));
    root.querySelector('[data-discard]')!.addEventListener('click', () => void run(async () => {
      const backup = await outbox(true);
      if (!backup) return;
      if (!confirm(
        '对象：当前账号在本设备的全部待同步修改。\n' +
        '后果：确认后将永久清除本设备的待同步队列并重新读取云端数据；未同步的修改仅能通过刚才下载的队列备份文件重新预览导入。\n\n' +
        '请确认队列备份已妥善保存，再继续放弃本设备待同步修改？',
      )) {
        setMessage('已取消放弃操作，本设备待同步队列未改变；刚才导出的队列备份可保留备查。');
        return;
      }
      await discardPending(backup); timerBar.sync(await repository.read()); source = undefined; sourceDeleted = []; choices = {}; area.replaceChildren();
      setMessage('已重新读取云端。可选择刚导出的队列文件，预览并合并需要保留的内容。');
    }));
    root.querySelector('[data-retry]')!.addEventListener('click', () => void run(async () => {
      timerBar.sync(await repository.read());
      setMessage('已完成云端核对与同步重试，最新状态见上方状态条。');
    }));
    timerBar.sync(await repository.read());
  } catch (error) { setMessage(error instanceof Error ? error.message : String(error), true); }
}
