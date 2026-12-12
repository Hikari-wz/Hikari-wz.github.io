import { dotCommands } from '../dot/commands.ts';
import type { DeskData } from '../academic/model.ts';
import { settle, reconcileUpdate } from '../academic/review.ts';
import { assertValid, reconcileReferences, type StudyRepository } from '../study/storage.ts';
import { apply, diff, materialize, equal, keyOf, type Entity } from './entities.ts';
import { cacheRead, cacheWrite, commandsRead, commandsWrite, exclusive,
  type Cache, type CommandQueue, type DeskCommand, type PrepAction, type PrepStatus, type TaskCommand,
} from './cache.ts';
import { prepDisposition, type PrepTask } from '../prep/model.ts';
import type { Session, Timer } from '../study/model.ts';
import { client, owner } from './client.ts';
import { fileMergeBlocked, fileMergeMessage } from './migration.ts';
import { onlyPrepCommands, outboxRequests, restoreSequence, studyChangesOnly, timerIndependentOf } from './outbox.ts';

export type SyncState = 'synced' | 'pending' | 'offline' | 'failed' | 'conflict';
export function syncStatus(state: SyncState, count = 0, detail = '') {
  window.dispatchEvent(new CustomEvent('desk-sync', { detail: { state, count, detail } }));
}
function announce() {
  const channel = new BroadcastChannel('hikari-study-dashboard');
  channel.postMessage('changed'); channel.close();
}
function snapshot(input: unknown): Entity[] {
  if (!Array.isArray(input)) throw new Error('云端响应格式异常。');
  const rows = input as Entity[];
  if (rows.some(row => !row || typeof row.kind !== 'string' || typeof row.id !== 'string' ||
    !Number.isSafeInteger(row.version) || row.version < 1 || typeof row.deleted !== 'boolean')) throw new Error('云端版本信息异常。');
  materialize(rows);
  return rows;
}
async function synchronize(user: string, cache: Cache, reportSynced = true) {
  if (cache.conflict) { syncStatus('conflict', cache.pending.length, cache.conflict); return; }
  try {
    while (cache.pending.length) {
      const pending = cache.pending[0];
      const { data, error } = await client().rpc('desk_commit', { operation_id: pending.id, changes: pending.changes });
      if (error) {
        if (error.code === '40001' || error.code?.startsWith('23') || error.code === '22023') {
          cache.conflict = error.message;
          await cacheWrite(user, cache);
          syncStatus('conflict', cache.pending.length, error.message);
          return;
        }
        throw error;
      }
      // Persist acknowledgement before advancing to the next queued operation.
      const next = { ...cache, rows: snapshot(data), pending: cache.pending.slice(1), initialized: true };
      await cacheWrite(user, next);
      Object.assign(cache, next);
    }
    const { data, error } = await client().rpc('desk_snapshot');
    if (error) throw error;
    cache.rows = snapshot(data);
    cache.initialized = true;
    await cacheWrite(user, cache);
    if (reportSynced) syncStatus('synced');
  } catch (error) {
    syncStatus(navigator.onLine ? 'failed' : 'offline', cache.pending.length,
      error && typeof error === 'object' && 'message' in error ? String(error.message) : '连接中断，已保存的待同步操作将重试。');
    if (!cache.initialized) throw new Error('首次使用必须联网成功读取云端数据。读取失败未被视为空数据库。');
  }
}
export function projected(cache: Cache): Entity[] {
  return cache.pending.reduce((rows, operation) => apply(rows, operation.changes), cache.rows);
}
export type WriteOutcome = 'confirmed' | 'pending' | 'conflict';
export function pendingWriteMessage(outcome: Exclude<WriteOutcome, 'confirmed'>) {
  return outcome === 'conflict'
    ? '修改已暂存于此设备，但同步存在冲突。请前往数据中心处理。'
    : '修改已暂存于此设备，待同步。请查看同步状态。';
}
type Update = Parameters<StudyRepository['update']>[0];
type OnLocalCommit = (data: DeskData) => void;
export type PrepWrite = { type: 'manual'; action: PrepAction; reason?: string }
  | { type: 'import' | 'restore' }
  | { type: 'timerFinish'; selections: { id: string; expected: number }[]; expectedTimer?: number };
type SkippedTask = { id: string; reason: 'missing' | 'terminal' | 'done' | 'scope' | 'changed' | 'paused' };
type CommandReceipt = { skipped: SkippedTask[] };
type WriteResult = { data: DeskData; outcome: WriteOutcome; skipped?: SkippedTask[] };
export type { PrepStatus } from './cache.ts';
export type CloudRepository = StudyRepository & {
  dot: ReturnType<typeof dotCommands>;
  verifiedRead(termId: string | null, targetWeek: string | null, bind?: boolean): Promise<VerifiedRead>;
  updateWithOutcome(change: Update, onLocalCommit?: OnLocalCommit, prep?: PrepWrite): Promise<WriteResult>;
  merge(expected: DeskData, approved: DeskData, tombstones: Entity[], rolling?: boolean): Promise<DeskData>;
  prepStatus(): Promise<PrepStatus>;
  previewOutbox(input: unknown): Promise<ReturnType<typeof outboxRequests>>;
  restoreOutbox(input: unknown): Promise<{ pending: number; conflict?: string }>;
  prepProtocol(): Promise<1 | 2>;
  taskVersions(tasks: readonly PrepTask[]): Promise<Record<string, number>>;
  recoverTimer(record: Session, timer: Timer, expectedTimer: number, selections: { id: string; expected: number }[]): Promise<WriteResult>;
};
export type VerifiedRead = { state: 'verified'; observation: unknown; pendingCount: 0 } |
  { state: 'offline' | 'failed' | 'pending' | 'conflict' | 'unavailable' | 'oversize';
    projection: DeskData | null; pendingCount: number; history?: { termId: string; upper: number } };

export class DotBindingLimitError extends Error {}

async function commandStatus(user: string, queue: CommandQueue): Promise<PrepStatus> {
  const { data, error, status } = await client().rpc('desk_prep_status');
  if (error && !(status === 404 || error.code === 'PGRST202')) throw error;
  if (error && queue.enabled) throw error;
  const result = error ? { protocol: 1 } as const : data as PrepStatus;
  if (result?.protocol !== 1 && result?.protocol !== 2) throw new Error('无法识别备考协议。');
  if (result.protocol === 2 || queue.enabled !== false) {
    queue.enabled = result.protocol === 2;
    if (result.protocol === 2) queue.planning = result;
    await commandsWrite(user, queue);
  }
  return result;
}

async function synchronizeCommands(user: string, queue: CommandQueue, cache: Cache, target?: string) {
  let receipt: CommandReceipt | undefined;
  let paused = false;
  if (cache.conflict || cache.pending.length) return { receipt, paused };
  if (queue.conflict) {
    syncStatus('conflict', queue.pending.length, queue.conflict);
    return { receipt, paused };
  }
  try {
    while (queue.pending.length) {
      const submit = (index: number) => {
        const operation = queue.pending[index];
        return client().rpc('desk_commit_v2', {
          operation_id: operation.id, changes: operation.changes, command: operation.command,
        });
      };
      let index = 0;
      let { data, error } = await submit(index);
      if (error?.code === '55000' && error.details === 'ROLLING_PREP_WRITES_PAUSED' &&
          onlyPrepCommands(queue.pending.slice(0, 1))) {
        paused = true;
        index = queue.pending.findIndex(operation => operation.command.type === 'timerFinish');
        if (index < 1 || !timerIndependentOf(queue.pending.slice(0, index), queue.pending[index])) {
          syncStatus('failed', queue.pending.length, error.message);
          return { receipt, paused };
        }
        // The earlier commands are Prep-only and independent of this timer.
        // Leave them in their original order with their original CAS and UUID.
        ({ data, error } = await submit(index));
      }
      if (error) {
        if (error.code === '40001' || error.code === '22023' || error.code?.startsWith('23')) {
          // An attempted bypass must not freeze the earlier queue after resume.
          if (index === 0) {
            queue.conflict = error.message;
            await commandsWrite(user, queue);
          }
          syncStatus('conflict', queue.pending.length, error.message);
          return { receipt, paused };
        }
        throw error;
      }
      if (queue.pending[index].id === target) receipt = data as CommandReceipt;
      // Retain the immutable operation until the confirmed business state is readable.
      const read = await client().rpc('desk_snapshot');
      if (read.error) throw read.error;
      cache.rows = snapshot(read.data);
      cache.initialized = true;
      await cacheWrite(user, cache);
      const next = { ...queue, pending: queue.pending.filter((_, at) => at !== index) };
      await commandsWrite(user, next);
      Object.assign(queue, next);
    }
    syncStatus('synced');
  } catch (error) {
    syncStatus(navigator.onLine ? 'failed' : 'offline', queue.pending.length,
      error && typeof error === 'object' && 'message' in error ? String(error.message) : '');
  }
  return { receipt, paused };
}

function restoredSequences(cache: Cache, queue: CommandQueue, requests: ReturnType<typeof outboxRequests>) {
  const legacy = restoreSequence(cache.pending, requests.legacy);
  const commands = restoreSequence(queue.pending, requests.commands);
  if (legacy.length !== requests.legacy.length ||
      (queue.pending.length && legacy !== cache.pending)) {
    throw new Error('本机有其他前序请求，请先核对各队列的原始顺序。');
  }
  let rows = cache.rows;
  for (const operation of legacy) {
    if (!studyChangesOnly(operation.changes, rows)) {
      throw new Error(`前序请求 ${operation.id} 会改变备考依赖的时区。已保留该备份，请核对原始队列。`);
    }
    rows = apply(rows, operation.changes);
    materialize(rows);
  }
  return { legacy, commands };
}

function prepCommand(intent: PrepWrite, changes: ReturnType<typeof diff>, rows: Entity[]): DeskCommand {
  if (intent.type === 'timerFinish') {
    if (intent.expectedTimer !== undefined &&
        changes.find(change => change.kind === 'timer')?.expected !== intent.expectedTimer) {
      throw new Error('计时的云端版本已变化，请核对现有记录。');
    }
    return { type: intent.type, selections: intent.selections };
  }
  const actions = changes.filter(row => row.kind === 'prepTasks').map(row => {
    const action: TaskCommand = {
      id: row.id, expected: row.expected,
      action: intent.type === 'manual' ? intent.action : row.expected === null ? 'create' : 'edit',
    };
    if (intent.type === 'manual' && intent.reason) action.reason = intent.reason;
    if (action.action === 'merge') {
      const target = rows.find(candidate => candidate.kind === 'prepTasks' &&
        candidate.id === (row.payload as PrepTask).mergedInto && !candidate.deleted);
      if (!target) throw new Error('合并目标已不存在。');
      action.targetExpected = target.version;
    }
    if (action.action === 'reorder') {
      const task = row.payload as PrepTask;
      action.members = Object.fromEntries(rows.filter(candidate => {
        if (candidate.kind !== 'prepTasks' || candidate.deleted) return false;
        const old = candidate.payload as PrepTask;
        return old.termId === task.termId && old.courseId === task.courseId && old.week === task.week &&
          prepDisposition(old) === 'active';
      }).map(candidate => [candidate.id, candidate.version]));
    }
    return action;
  });
  return { type: intent.type, actions };
}
export async function openCloudRepository(): Promise<CloudRepository> {
  const user = await owner();
  let closed = false;
  async function check() {
    if (closed || await owner() !== user) throw new Error('登录状态已改变，请重新打开页面。');
  }
  async function read() {
    return exclusive(user, async () => {
      await check();
      const cache = await cacheRead(user);
      const queue = await commandsRead(user);
      await synchronize(user, cache, !queue.pending.length);
      if (queue.pending.length) await synchronizeCommands(user, queue, cache);
      await check();
      const data = materialize(projected(cache));
      settle(data, Date.now());
      return data;
    });
  }
  const mutate = (change: Update, at?: number, tombstones: Entity[] = [], onLocalCommit?: OnLocalCommit, prep?: PrepWrite) => exclusive<WriteResult>(user, async () => {
      await check();
      const cache = await cacheRead(user);
      const queue = await commandsRead(user);
      await synchronize(user, cache, !queue.pending.length);
      const paused = queue.pending.length ? (await synchronizeCommands(user, queue, cache)).paused : false;
      await check();
      if (cache.conflict || queue.conflict) throw new Error('待同步操作存在冲突，请先在数据中心处理。');
      if (queue.pending.length && !(paused && onlyPrepCommands(queue.pending))) {
        throw new Error('已有备考操作等待云端确认，请先同步或导出。');
      }
      const rows = projected(cache);
      const data = materialize(rows);
      const now = at ?? Date.now();
      settle(data, now);
      const before = structuredClone(data);
      change(data);
      reconcileReferences(before, data);
      reconcileUpdate(before, data, now);
      assertValid(data);
      let changes = diff(rows, data);
      for (const tombstone of tombstones) {
        const old = rows.find(row => keyOf(row) === keyOf(tombstone));
        if (old?.deleted || changes.some(row => keyOf(row) === keyOf(tombstone))) continue;
        if (old) throw new Error('来源删除尚未在预览中确认。');
        changes.push({ kind: tombstone.kind, id: tombstone.id, ordinal: tombstone.ordinal, payload: null, expected: null, deleted: true });
      }
      const operationId = changes.length ? crypto.randomUUID() : undefined;
      if (operationId && prep) {
        const enabled = queue.enabled || (await commandStatus(user, queue)).protocol === 2;
        if (enabled) {
          if (prep.type === 'manual' || prep.type === 'import') changes = changes.filter(row => row.kind === 'prepTasks');
          if (prep.type === 'timerFinish') changes = changes.filter(row => row.kind === 'timer' || row.kind === 'sessions');
          if (!changes.length) return { data: materialize(projected(cache)), outcome: 'confirmed' };
          const command = prepCommand(prep, changes, rows);
          const operation = { id: operationId, changes, command };
          if (queue.pending.length && !timerIndependentOf(queue.pending, operation)) {
            throw new Error('此操作依赖尚未同步的备考请求，请先处理该队列。');
          }
          queue.pending.push(operation);
          await commandsWrite(user, queue);
          syncStatus('pending', cache.pending.length + queue.pending.length);
          const { receipt } = await synchronizeCommands(user, queue, cache, operationId);
          await check();
          announce();
          const pending = queue.pending.some(item => item.id === operationId);
          const outcome = pending ? queue.conflict ? 'conflict' : 'pending' : 'confirmed';
          return { data: materialize(projected(cache)), outcome, skipped: receipt?.skipped };
        }
      }
      if (operationId) {
        if (queue.pending.length && (prep || !studyChangesOnly(changes, rows))) {
          throw new Error('此操作依赖尚未同步的备考请求，请先处理该队列。');
        }
        cache.pending.push({ id: operationId, changes });
        await cacheWrite(user, cache); // No successful acceptance before IndexedDB commits.
        syncStatus('pending', cache.pending.length);
        announce();
        onLocalCommit?.(data);
        await synchronize(user, cache, !queue.pending.length);
        if (queue.pending.length) await synchronizeCommands(user, queue, cache);
      }
      await check();
      const pending = operationId ? cache.pending.some(operation => operation.id === operationId) : cache.pending.length > 0;
      const outcome = pending ? (cache.conflict ? 'conflict' : 'pending') : 'confirmed';
      return { data: materialize(projected(cache)), outcome };
    });
  return {
    read,
    dot: dotCommands(user, check, async () => {
      if (!navigator.onLine) throw new Error('请联网后核对云端数据。');
      const cache = await cacheRead(user);
      const queue = await commandsRead(user);
      if (cache.pending.length) await synchronize(user, cache, false);
      if (queue.pending.length) await synchronizeCommands(user, queue, cache);
      await check();
      if (cache.conflict || queue.conflict || cache.pending.length || queue.pending.length) {
        throw new Error('请先到数据中心导出并处理待同步修改。');
      }
    }),
    verifiedRead: (termId, targetWeek, bind = false) => exclusive(user, async () => {
      await check();
      const cache = await cacheRead(user);
      const queue = await commandsRead(user);
      const fallback = (state: Exclude<VerifiedRead['state'], 'verified'>): VerifiedRead => {
        const pendingCount = cache.pending.length + queue.pending.length;
        syncStatus(state === 'unavailable' || state === 'oversize' ? 'failed' : state, pendingCount);
        return { state, projection: cache.initialized ? materialize(projected(cache)) : null, pendingCount };
      };
      try {
        if (cache.pending.length) await synchronize(user, cache, false);
        if (queue.pending.length) await synchronizeCommands(user, queue, cache);
      } catch {
        await check();
        return fallback(navigator.onLine ? 'failed' : 'offline');
      }
      await check();
      if (cache.conflict || queue.conflict) return fallback('conflict');
      if (cache.pending.length || queue.pending.length) return fallback(navigator.onLine ? 'pending' : 'offline');
      const { data, error, status } = await client().rpc('desk_dot_read', { term_id: termId, target_week: targetWeek, bind });
      await check();
      if (bind && error?.code === 'P0001' && error.details === 'DOT_SNAPSHOT_LIMIT') {
        throw new DotBindingLimitError();
      }
      if (status === 404 || error?.code === 'PGRST202' || data?.protocol === 1) return fallback('unavailable');
      if (error || data?.protocol !== 2) return fallback(navigator.onLine ? 'failed' : 'offline');
      if (data.tooLarge) return { state: 'oversize', projection: null, pendingCount: 0,
        history: typeof data.termId === 'string' && Number.isSafeInteger(data.upper)
          ? { termId: data.termId, upper: data.upper } : undefined };
      syncStatus('synced');
      return { state: 'verified', observation: data, pendingCount: 0 };
    }),
    update: async (change, at) => (await mutate(change, at)).data,
    updateWithOutcome: (change, onLocalCommit, prep) => mutate(change, undefined, [], onLocalCommit, prep),
    merge: async (expected, approved, tombstones, rolling) => (await mutate(state => {
      if (!equal(state, expected)) throw new Error('云端或学业状态已改变，请重新选择文件并预览。');
      const approvedMaterials = new Map((approved.prepMaterials ?? []).map(item => [item.id, item]));
      const removed = new Set(tombstones.filter(row => row.kind === 'prepMaterials').map(row => row.id));
      if (state.prepMaterials?.some(item => fileMergeBlocked(item,
        removed.has(item.id) ? undefined : approvedMaterials.get(item.id)))) throw new Error(fileMergeMessage);
      Object.assign(state, structuredClone(approved));
    }, undefined, tombstones, undefined, rolling ? { type: 'restore' } : undefined)).data,
    prepStatus: () => exclusive(user, async () => {
      await check();
      const queue = await commandsRead(user);
      const result = await commandStatus(user, queue).catch(error => {
        if (queue.planning) return { ...queue.planning, stale: true } satisfies PrepStatus;
        throw error;
      });
      await check();
      return result;
    }),
    prepProtocol: () => exclusive(user, async () => {
      await check();
      const queue = await commandsRead(user);
      try { return (await commandStatus(user, queue)).protocol; }
      catch { return queue.enabled ? 2 : 1; }
    }),
    taskVersions: tasks => exclusive(user, async () => {
      await check();
      const rows = projected(await cacheRead(user));
      return Object.fromEntries(tasks.flatMap(task => {
        const row = rows.find(candidate => candidate.kind === 'prepTasks' && candidate.id === task.id);
        return row && !row.deleted && equal(row.payload, task) ? [[task.id, row.version]] : [];
      }));
    }),
    previewOutbox: input => exclusive(user, async () => {
      await check();
      const requests = outboxRequests(input, user);
      restoredSequences(await cacheRead(user), await commandsRead(user), requests);
      return requests;
    }),
    restoreOutbox: input => exclusive(user, async () => {
      await check();
      const requests = outboxRequests(input, user);
      const cache = await cacheRead(user);
      const queue = await commandsRead(user);
      const { legacy, commands } = restoredSequences(cache, queue, requests);
      if ((await commandStatus(user, queue)).protocol !== 2) throw new Error('当前账号尚未启用 v2 队列协议。');
      if (!cache.initialized) throw new Error('请先联网读取此账号的云端数据。');
      await check();
      // Never import the file's snapshot. Store the preceding requests first
      // so a partial IndexedDB failure cannot release a dependent v2 command.
      if (legacy !== cache.pending) {
        cache.pending = legacy;
        await cacheWrite(user, cache);
      }
      if (commands !== queue.pending) {
        queue.pending = commands;
        await commandsWrite(user, queue);
      }
      await check();
      await synchronize(user, cache, !queue.pending.length);
      await synchronizeCommands(user, queue, cache);
      await check();
      announce();
      return { pending: cache.pending.length + queue.pending.length, conflict: cache.conflict ?? queue.conflict };
    }),
    recoverTimer: (record, timer, expectedTimer, selections) => mutate(state => {
      const existing = state.sessions.find(session => session.id === record.id);
      if (existing) {
        if (!equal(existing, record)) throw new Error('云端已有相同标识但内容不同的学习记录。');
        return;
      }
      if (!equal(state.timer, timer)) throw new Error('原计时已变化，请先核对云端记录。');
      state.sessions.push(record);
      state.timer = null;
    }, undefined, [], undefined, { type: 'timerFinish', expectedTimer, selections }),
    restore: async () => { throw new Error('云端模式禁止整库覆盖。请打开数据中心，预览并合并备份。'); },
    close: () => { closed = true; },
  };
}
export async function discardPending(expected: Awaited<ReturnType<typeof outboxBackup>>) {
  const user = await owner();
  await exclusive(user, async () => {
    const cache = await cacheRead(user);
    const queue = await commandsRead(user);
    if (user !== expected.accountId || await owner() !== user || !equal(cache.pending, expected.cache.pending) ||
        !equal(queue.pending, expected.commands.pending)) {
      throw new Error('队列在下载后发生变化，已保留全部请求，请重新导出核对。');
    }
    // Reverse restore order: never leave dependent commands without their prefix.
    const hadCommands = queue.pending.length > 0;
    if (hadCommands || queue.conflict) {
      queue.pending = []; delete queue.conflict;
      try { await commandsWrite(user, queue); }
      catch { throw new Error('未能清除 v2 命令，两个队列均未改变。请保留刚下载的备份。'); }
    }
    if (cache.pending.length || cache.conflict) {
      cache.pending = []; delete cache.conflict;
      try {
        if (await owner() !== user) throw new Error('账户已改变。');
        await cacheWrite(user, cache);
      } catch {
        throw new Error((hadCommands ? 'v2 命令已清除，' : '') +
          'v1 队列仍保留，后续可能同步。请保留首次下载的完整备份，核对云端和本机队列后再恢复。');
      }
    }
  });
  announce();
}
export async function pendingBackup() {
  const user = await owner();
  return exclusive(user, () => cacheRead(user));
}
export async function commandBackup() {
  const user = await owner();
  return exclusive(user, () => commandsRead(user));
}

export async function outboxBackup() {
  const accountId = await owner();
  return exclusive(accountId, async () => ({
    accountId, cache: await cacheRead(accountId), commands: await commandsRead(accountId),
  }));
}
