import type { DotDelivery } from '../dot/commands.ts';
import type { Change, Entity } from './entities.ts';
export interface Pending { id: string; changes: Change[] }
export interface Cache { rows: Entity[]; pending: Pending[]; initialized: boolean; conflict?: string }
export const blankCache = (): Cache => ({ rows: [], pending: [], initialized: false });
export type PrepAction = 'create' | 'edit' | 'reschedule' | 'archive' | 'merge' | 'complete' | 'reopen' | 'reorder';
export type TaskCommand = { id: string; expected: number | null; action: PrepAction; reason?: string;
  members?: Record<string, number>; targetExpected?: number };
export type DeskCommand = { type: 'manual' | 'import' | 'restore'; actions: TaskCommand[] }
  | { type: 'timerFinish'; selections: { id: string; expected: number }[] };
export type PrepStatus = { protocol: 1 } | {
  protocol: 2; serverNow: string; week: string; timezone: string; start: string; end: string;
  pendingTimezone: string | null; startedAt: string; initialWeek: string; initialTimezone: string; upper: number;
  writesEnabled: boolean;
  stale?: true;
};
export type CommandQueue = { pending: (Pending & { command: DeskCommand })[]; conflict?: string;
  enabled?: boolean; planning?: Extract<PrepStatus, { protocol: 2 }> };
// Separate from the immutable legacy database. Every account has its own cache and durable outbox.
async function database(name = 'hikari-desk-cloud-v1') {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('accounts');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function readAccount<T>(user: string, fallback: T, name?: string): Promise<T> {
  const db = await database(name);
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('accounts', 'readonly');
      const read = tx.objectStore('accounts').get(user);
      tx.oncomplete = () => resolve(read.result ?? fallback);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
async function writeAccount(user: string, value: Cache | CommandQueue | DotDelivery | null, name?: string) {
  const db = await database(name);
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('accounts', 'readwrite');
      tx.objectStore('accounts').put(value, user);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('待同步队列保存失败，本次写入未被接受。'));
    });
  } finally { db.close(); }
}
export const cacheRead = (user: string) => readAccount(user, blankCache());
export const cacheWrite = (user: string, value: Cache) => writeAccount(user, value);
const commandsDatabase = 'hikari-desk-commands-v2';
export const commandsRead = (user: string) => readAccount<CommandQueue>(user, { pending: [] }, commandsDatabase);
export const commandsWrite = (user: string, value: CommandQueue) => writeAccount(user, value, commandsDatabase);
const dotDatabase = 'hikari-desk-dot-delivery-v1';
export const dotDeliveryRead = (user: string) => readAccount<DotDelivery | null>(user, null, dotDatabase);
export const dotDeliveryWrite = (user: string, value: DotDelivery | null) => writeAccount(user, value, dotDatabase);
export async function exclusive<T>(user: string, task: () => Promise<T>): Promise<T> {
  if (!navigator.locks) return Promise.reject(new Error('浏览器不支持可靠的多窗口写入锁，请更新浏览器。'));
  return await navigator.locks.request('hikari-desk-' + user, task);
}
