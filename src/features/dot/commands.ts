import { equal } from '../desk/entities.ts';
import { client } from '../desk/client.ts';
import { dotDeliveryRead, dotDeliveryWrite, exclusive } from '../desk/cache.ts';
import type { ProposalEffects } from './proposal.ts';

export type DotCommand =
  | { type: 'save'; proposalJson: string; expectedEffects: ProposalEffects }
  | { type: 'apply'; proposalId: string; expectedVersion: number }
  | { type: 'reject' | 'undo'; proposalId: string; expectedVersion: number; reason: string };
export interface DotReceipt {
  operationId: string; type: DotCommand['type']; proposalId: string; version: number;
  status: string; acceptedAt: string; eventSeq?: number; postVersions?: Record<string, number>;
}
export interface DotDelivery { id: string; command: DotCommand; receipt?: DotReceipt }
export type DotRead = 'desk_dot_preview' | 'desk_dot_proposals' | 'desk_dot_proposal' | 'desk_dot_undo_preview';

export function dotCommands(user: string, check: () => Promise<void>, drain: () => Promise<void>) {
  async function rpc(name: DotRead | 'desk_dot_receipt' | 'desk_dot_command', args: Record<string, unknown>) {
    await check();
    const { data: { session } } = await client().auth.getSession();
    if (!session || session.user.id !== user) throw new Error('账户已改变。');
    const { data, error } = await client().rpc(name, args).setHeader('Authorization', 'Bearer ' + session.access_token);
    await check();
    if (error) throw Object.assign(new Error([error.message, error.details].filter(Boolean).join(' · ')), {code: error.code});
    return data;
  }
  async function deliver(entry: DotDelivery, recovering: boolean) {
    const { id, command } = entry;
    let receipt: DotReceipt;
    {
      if (recovering) {
        // A known receipt is still replayed: the handler verifies the complete canonical request.
        const lookup = await rpc('desk_dot_receipt', {operation_id: id});
        if (lookup?.operationId !== id || typeof lookup.found !== 'boolean' || (entry.receipt && !lookup.found)) throw new Error('无法核对原命令。');
      }
      try {
        const result = await rpc('desk_dot_command', {operation_id: id, command});
        const proposalId = command.type === 'save' ? JSON.parse(command.proposalJson).proposalId : command.proposalId;
        if (result?.operationId !== id || result.type !== command.type || result.proposalId !== proposalId.toLowerCase()
          || !Number.isSafeInteger(result.version)) throw new Error('回执与命令不匹配。');
        receipt = result as DotReceipt;
      } catch (error) {
        if (error instanceof Error && 'code' in error && ['22023','40001','55000','42501'].includes(String(error.code))) {
          await dotDeliveryWrite(user, null);
          throw error;
        }
        throw new Error('提交结果未知。已保留原命令，请查询并重试。');
      }
      await dotDeliveryWrite(user, {...entry, receipt});
    }
    try {
      const detail = await rpc('desk_dot_proposal', {proposal_id: receipt.proposalId});
      if (detail?.proposalId !== receipt.proposalId || !Number.isSafeInteger(detail.version) || detail.version < receipt.version ||
        (detail.version === receipt.version && detail.status !== receipt.status)) throw new Error();
      if (receipt.eventSeq !== undefined) {
        const event = receipt.type === 'undo' ? detail.undoneResult : detail.appliedResult;
        if (event?.eventSeq !== receipt.eventSeq || event.operationId !== id || !equal(receipt.postVersions,event.postVersions)) throw new Error();
      }
      await dotDeliveryWrite(user, null);
      return { receipt, detail };
    } catch {
      throw new Error('服务器已提交，复读失败。已保存回执，可再次核对。');
    }
  }
  return {
    read: rpc as (name: DotRead, args: Record<string, unknown>) => ReturnType<typeof rpc>,
    pending: async () => { await check(); return dotDeliveryRead(user); },
    submit: (command: DotCommand) => exclusive(user, async () => {
      await check();
      if (await dotDeliveryRead(user)) throw new Error('请先核对本机上一条命令。');
      await drain();
      const entry = {id: crypto.randomUUID(), command};
      await check();
      await dotDeliveryWrite(user, entry);
      return deliver(entry, false);
    }),
    recover: () => exclusive(user, async () => {
      await check();
      const entry = await dotDeliveryRead(user);
      if (!entry) throw new Error('本机没有待核对的命令。');
      if (!entry.receipt) await drain();
      return deliver(entry, true);
    }),
  };
}
