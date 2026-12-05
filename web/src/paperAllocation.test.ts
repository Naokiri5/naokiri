import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './api';
import { PAPER_ALLOCATION_PENDING_KEY, loadPaperAllocation, submitPaperAllocation, type PaperAllocationIntent } from './paperAllocation';

const uuid = 'a0000000-0000-4000-8000-000000000020';
function storage() {
  const data = new Map<string, string>();
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); } };
}
const intent: PaperAllocationIntent = { requestId: uuid, amount: 12.34, direction: 'DEPOSIT' };
const receipt = { allocationReceipt: { ledgerId: 'allocation_' + uuid, replayed: true } };

describe('PAPER allocation retry identity', () => {
  it('keeps the same exact intent through connection loss, reload, and acknowledgement', async () => {
    const store = storage(), createId = vi.fn(() => uuid);
    const send = vi.fn().mockRejectedValueOnce(new Error('network lost')).mockResolvedValueOnce(receipt);
    await expect(submitPaperAllocation(store, { amount: 12.34, direction: 'DEPOSIT' }, send, createId)).rejects.toThrow('network lost');
    expect(loadPaperAllocation(store)).toEqual(intent);
    await expect(submitPaperAllocation(store, { amount: 30, direction: 'WITHDRAW' }, send, createId)).rejects.toThrow('pending allocation');
    expect(send).toHaveBeenCalledTimes(1);
    await submitPaperAllocation(store, { amount: 12.34, direction: 'DEPOSIT' }, send, createId);
    expect(send.mock.calls).toEqual([[intent], [intent]]);
    expect(createId).toHaveBeenCalledTimes(1);
    expect(loadPaperAllocation(store)).toBeNull();
  });

  it.each([401, 403, 409, 429, 500, 503])('retains pending UUID on uncertain HTTP %i', async status => {
    const store = storage();
    await expect(submitPaperAllocation(store, intent, async () => { throw new ApiError(status, 'not acknowledged'); }, () => uuid)).rejects.toThrow();
    expect(loadPaperAllocation(store)).toEqual(intent);
  });

  it('does not interpret a malformed success body as settlement', async () => {
    const store = storage();
    await expect(submitPaperAllocation(store, intent, async () => ({}), () => uuid)).rejects.toThrow('receipt');
    expect(loadPaperAllocation(store)).toEqual(intent);
  });

  it('clears a definitive insufficient-cash rejection and allows a new intent', async () => {
    const store = storage();
    await expect(submitPaperAllocation(store, { ...intent, direction: 'WITHDRAW' }, async () => {
      throw new ApiError(409, 'Cannot remove more than available paper cash');
    }, () => uuid)).rejects.toThrow('Cannot remove');
    expect(loadPaperAllocation(store)).toBeNull();
  });

  it('never dispatches when durable pending intent storage is unavailable or malformed', async () => {
    const store = storage(), send = vi.fn();
    store.setItem(PAPER_ALLOCATION_PENDING_KEY, '{"requestId":"broken"}');
    await expect(submitPaperAllocation(store, intent, send, () => uuid)).rejects.toThrow('pending allocation');
    expect(send).not.toHaveBeenCalled();
    store.removeItem(PAPER_ALLOCATION_PENDING_KEY);
    const unavailable = { ...store, setItem: () => { throw new Error('quota'); } };
    await expect(submitPaperAllocation(unavailable, intent, send, () => uuid)).rejects.toThrow('quota');
    expect(send).not.toHaveBeenCalled();
  });
});
