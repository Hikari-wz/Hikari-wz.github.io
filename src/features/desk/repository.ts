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
async function synchronize(user: string, cache: Cache) {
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
    syncStatus('synced');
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
type CloudRepository = StudyRepository & {
  updateWithOutcome(change: Update, onLocalCommit?: OnLocalCommit, prep?: PrepWrite): Promise<WriteResult>;
  merge(expected: DeskData, approved: DeskData, tombstones: Entity[], rolling?: boolean): Promise<DeskData>;
  prepStatus(): Promise<PrepStatus>;
  prepProtocol(): Promise<1 | 2>;
  taskVersions(tasks: readonly PrepTask[]): Promise<Record<string, number>>;
  recoverTimer(record: Session, timer: Timer, expectedTimer: number, selections: { id: string; expected: number }[]): Promise<WriteResult>;
};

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
  if (cache.conflict || cache.pending.length) return;
  if (queue.conflict) {
    syncStatus('conflict', queue.pending.length, queue.conflict);
    return;
  }
  try {
    while (queue.pending.length) {
      const operation = queue.pending[0];
      const { data, error } = await client().rpc('desk_commit_v2', {
        operation_id: operation.id, changes: operation.changes, command: operation.command,
      });
      if (error) {
        if (error.code === '40001' || error.code === '22023' || error.code?.startsWith('23')) {
          queue.conflict = error.message;
          await commandsWrite(user, queue);
          syncStatus('conflict', queue.pending.length, queue.conflict);
          return;
        }
        throw error;
      }
      if (operation.id === target) receipt = data as CommandReceipt;
      // Retain the immutable operation until the confirmed business state is readable.
      const read = await client().rpc('desk_snapshot');
      if (read.error) throw read.error;
      cache.rows = snapshot(read.data);
      cache.initialized = true;
      await cacheWrite(user, cache);
      const next = { ...queue, pending: queue.pending.slice(1) };
      await commandsWrite(user, next);
      Object.assign(queue, next);
    }
    syncStatus('synced');
  } catch (error) {
    syncStatus(navigator.onLine ? 'failed' : 'offline', queue.pending.length,
      error && typeof error === 'object' && 'message' in error ? String(error.message) : '');
  }
  return receipt;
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
      await synchronize(user, cache);
      const queue = await commandsRead(user);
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
      await synchronize(user, cache);
      const queue = await commandsRead(user);
      if (queue.pending.length) await synchronizeCommands(user, queue, cache);
      await check();
      if (cache.conflict || queue.conflict) throw new Error('待同步操作存在冲突，请先在数据中心处理。');
      if (queue.pending.length) throw new Error('已有备考操作等待云端确认，请先同步或导出。');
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
          queue.pending.push({ id: operationId, changes, command });
          await commandsWrite(user, queue);
          syncStatus('pending', cache.pending.length + queue.pending.length);
          const receipt = await synchronizeCommands(user, queue, cache, operationId);
          await check();
          announce();
          const outcome = queue.conflict ? 'conflict' : queue.pending.length ? 'pending' : 'confirmed';
          return { data: materialize(projected(cache)), outcome, skipped: receipt?.skipped };
        }
      }
      if (operationId) {
        cache.pending.push({ id: operationId, changes });
        await cacheWrite(user, cache); // No successful acceptance before IndexedDB commits.
        syncStatus('pending', cache.pending.length);
        announce();
        onLocalCommit?.(data);
        await synchronize(user, cache);
      }
      await check();
      const pending = operationId ? cache.pending.some(operation => operation.id === operationId) : cache.pending.length > 0;
      const outcome = pending ? (cache.conflict ? 'conflict' : 'pending') : 'confirmed';
      return { data: materialize(projected(cache)), outcome };
    });
  return {
    read,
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
export async function discardPending() {
  const user = await owner();
  await exclusive(user, async () => {
    const cache = await cacheRead(user);
    cache.pending = []; delete cache.conflict;
    await cacheWrite(user, cache);
    const queue = await commandsRead(user);
    queue.pending = []; delete queue.conflict;
    await commandsWrite(user, queue);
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
