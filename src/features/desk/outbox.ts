import { equal, keyOf, kinds, type Change, type Entity } from './entities.ts';
import type { CommandQueue, Pending } from './cache.ts';

export type PendingCommand = CommandQueue['pending'][number];
const actionNames = ['create', 'edit', 'reschedule', 'archive', 'merge', 'complete', 'reopen', 'reorder'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const taskId = /^[A-Za-z0-9_-]{1,100}$/;
const record = (item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item);
const version = (item: unknown) => typeof item === 'number' && Number.isSafeInteger(item) && item > 0;
const keys = (item: Record<string, unknown>, allowed: string[]) => Object.keys(item).every(field => allowed.includes(field));

export function studyChangesOnly(changes: Change[], rows?: Entity[]) {
  return changes.some(change => change.kind !== 'adjustments') && changes.every(change => {
    if (['sessions', 'timer', 'plans', 'reviews', 'adjustments'].includes(change.kind)) return true;
    if (change.kind !== 'settings' || change.id !== 'current' || change.deleted || !record(change.payload)) return false;
    if (!rows) return typeof change.payload.timezone === 'string';
    const current = rows?.find(row => row.kind === 'settings' && row.id === change.id)?.payload;
    return record(current) && current.timezone === change.payload.timezone;
  });
}

export function onlyPrepCommands(pending: PendingCommand[]) {
  return pending.length > 0 && pending.every(operation =>
    (operation.command.type === 'manual' || operation.command.type === 'import') &&
    operation.changes.length > 0 && operation.changes.every(change => change.kind === 'prepTasks'));
}

export function timerIndependentOf(prep: PendingCommand[], timer: PendingCommand) {
  if (!onlyPrepCommands(prep) || timer.command.type !== 'timerFinish') return false;
  const selected = new Set(timer.command.selections.map(selection => selection.id));
  return prep.every(operation => operation.command.type !== 'timerFinish' &&
    operation.command.actions.every(action => !selected.has(action.id) &&
      !Object.keys(action.members ?? {}).some(id => selected.has(id))) &&
    operation.changes.every(change => !record(change.payload) || !selected.has(String(change.payload.mergedInto))));
}

function validChanges(input: unknown): input is Change[] {
  return Array.isArray(input) && input.length > 0 && input.length <= 100_000 &&
    input.every(change => record(change) && kinds.includes(change.kind as Change['kind']) &&
      typeof change.id === 'string' && change.id.length > 0 && change.id.length <= 200 &&
      typeof change.ordinal === 'number' && Number.isInteger(change.ordinal) && change.ordinal >= 0 && change.ordinal <= 999_999_999 &&
      (change.expected === null || version(change.expected)) && typeof change.deleted === 'boolean' &&
      Object.hasOwn(change, 'payload') && (!change.deleted || change.payload === null)) &&
    new Set(input.map(keyOf)).size === input.length;
}

function validOperation(input: unknown): input is Pending {
  return record(input) && typeof input.id === 'string' && uuid.test(input.id) && validChanges(input.changes);
}

function validCommand(operation: unknown): operation is PendingCommand {
  if (!validOperation(operation) || !('command' in operation) || !record(operation.command)) return false;
  const { command, changes } = operation;
  if (command.type === 'timerFinish') {
    const timer = changes.find(change => change.kind === 'timer' && change.id === 'current');
    const session = changes.find(change => change.kind === 'sessions');
    const selections = command.selections;
    return keys(command, ['type', 'selections']) && changes.length === 2 &&
      !!timer && !timer.deleted && timer.payload === null && version(timer.expected) &&
      !!session && !session.deleted && session.expected === null && record(session.payload) && session.payload.id === session.id &&
      Array.isArray(selections) && selections.length <= 500 &&
      selections.every(item => record(item) && keys(item, ['id', 'expected']) &&
        typeof item.id === 'string' && taskId.test(item.id) && version(item.expected)) &&
      new Set(selections.map(item => item.id)).size === selections.length;
  }
  if (!['manual', 'import', 'restore'].includes(String(command.type)) || !keys(command, ['type', 'actions'])) return false;
  const tasks = new Map(changes.filter(change => change.kind === 'prepTasks').map(change => [change.id, change]));
  if (command.type !== 'restore' && tasks.size !== changes.length) return false;
  if (command.type === 'restore' && changes.some(change => change.kind === 'prepMaterials')) return false;
  return Array.isArray(command.actions) && command.actions.length === tasks.size &&
    new Set(command.actions.map(item => item?.id)).size === tasks.size &&
    command.actions.every(item => {
      if (!record(item) || !keys(item, ['id', 'expected', 'action', 'reason', 'members', 'targetExpected']) ||
          typeof item.id !== 'string' || !taskId.test(item.id) || !actionNames.includes(String(item.action))) return false;
      const task = tasks.get(item.id);
      return !!task && !task.deleted && record(task.payload) && task.payload.id === item.id && task.expected === item.expected &&
        (command.type !== 'import' || item.action === 'create') &&
        (command.type !== 'restore' || item.action === 'create' || item.action === 'edit') &&
        (item.action === 'create' ? task.expected === null : version(task.expected)) &&
        (!Object.hasOwn(item, 'reason') || (typeof item.reason === 'string' && item.reason.trim().length > 0 && item.reason.trim().length <= 500)) &&
        (item.action === 'reorder' ? record(item.members) && Object.entries(item.members).every(([id, value]) => taskId.test(id) && version(value))
          : !Object.hasOwn(item, 'members')) &&
        (item.action === 'merge' ? version(item.targetExpected) : !Object.hasOwn(item, 'targetExpected'));
    });
}

export function outboxRequests(input: unknown, user: string) {
  if (!record(input) || input.format !== 'hikari-desk-outbox' || input.version !== 2) {
    throw new Error('无法识别 v2 待同步备份。');
  }
  if (input.accountId !== user) {
    throw new Error(input.accountId === undefined
      ? '这份旧版 v2 备份未标记账号，无法安全重放。请保留文件，核对来源设备和云端记录。'
      : '这份待同步备份属于其他账号。');
  }
  if (!record(input.cache) || !record(input.commands) || !Array.isArray(input.cache.pending) ||
      !Array.isArray(input.commands.pending) || input.commands.pending.length === 0) {
    throw new Error('v2 待同步备份结构无效。');
  }
  const { pending: legacy } = input.cache;
  const { pending: commands } = input.commands;
  if (!legacy.every(validOperation) || !commands.every(validCommand)) {
    const index = [...legacy.map(validOperation), ...commands.map(validCommand)].indexOf(false);
    throw new Error(`第 ${index + 1} 项待同步请求无法安全恢复。请保留原文件，核对请求内容。`);
  }
  const unsupported = legacy.find(operation => !studyChangesOnly(operation.changes));
  if (unsupported) throw new Error(`前序请求 ${unsupported.id} 需要旧版合并流程。请保留原文件，此批请求尚未恢复。`);
  const ids = [...legacy, ...commands].map(operation => operation.id.toLowerCase());
  if (new Set(ids).size !== ids.length) throw new Error('备份含重复的请求标识。');
  return { legacy, commands };
}

export function restoreSequence<T extends Pending>(local: T[], imported: T[]) {
  if (local.slice(0, imported.length).some((operation, index) => !equal(operation, imported[index]))) {
    throw new Error('本机队列与文件顺序或内容不同。两边的请求均已保留，请先核对。');
  }
  return imported.length > local.length ? imported : local;
}
