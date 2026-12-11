import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './api';
import {
  PAPER_ALLOCATION_PENDING_KEY, beginPaperAllocation, checkPaperAllocationReceipt, loadPaperAllocation, type PaperAllocationIntent,
} from './paperAllocation';

const uuid = 'a0000000-0000-4000-8000-000000000020';
function storage() {
  const data = new Map<string, string>();
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); } };
}
const intent: PaperAllocationIntent = { requestId: uuid, amount: 12.34, direction: 'DEPOSIT' };
const receipt = { allocationReceipt: { ledgerId: 'allocation_' + uuid, replayed: true } };
const readReceipt = { status: 'BOOKED', ledgerId: 'allocation_' + uuid };
const nextId = 'a0000000-0000-4000-8000-000000000021';

describe('PAPER allocation retry identity', () => {
  it('retries only the original exact input from the current mounted attempt', async () => {
    const store = storage(), createId = vi.fn(() => uuid);
    const send = vi.fn().mockRejectedValueOnce(new Error('network lost')).mockResolvedValueOnce(receipt);
    const input = { amount: 12.34, direction: 'DEPOSIT' as const };
    const attempt = beginPaperAllocation(store, input, createId);
    expect(store.getItem(PAPER_ALLOCATION_PENDING_KEY)).toBe(uuid);
    await expect(attempt.submit(send)).rejects.toThrow('network lost');
    input.amount = 30;
    expect(() => beginPaperAllocation(store, { amount: 30, direction: 'WITHDRAW' }, createId)).toThrow('pending allocation');
    expect(send).toHaveBeenCalledTimes(1);
    await attempt.submit(send);
    expect(send.mock.calls).toEqual([[intent], [intent]]);
    expect(createId).toHaveBeenCalledTimes(1);
    expect(loadPaperAllocation(store)).toBeNull();
  });

  it.each([401, 403, 409, 429, 500, 503])('retains pending UUID on uncertain HTTP %i', async status => {
    const store = storage();
    const attempt = beginPaperAllocation(store, intent, () => uuid);
    await expect(attempt.submit(async () => { throw new ApiError(status, 'not acknowledged'); })).rejects.toThrow();
    expect(store.getItem(PAPER_ALLOCATION_PENDING_KEY)).toBe(uuid);
  });

  it('does not interpret a malformed success body as settlement', async () => {
    const store = storage();
    const attempt = beginPaperAllocation(store, intent, () => uuid);
    await expect(attempt.submit(async () => ({}))).rejects.toThrow('receipt');
    expect(loadPaperAllocation(store)).toBe(uuid);
  });

  it('retains the ID on an insufficient-cash denial until a durable result is confirmed', async () => {
    const store = storage();
    const attempt = beginPaperAllocation(store, { ...intent, direction: 'WITHDRAW' }, () => uuid);
    await expect(attempt.submit(async () => {
      throw new ApiError(409, 'Cannot remove more than available paper cash');
    })).rejects.toThrow('Cannot remove');
    expect(loadPaperAllocation(store)).toBe(uuid);
    expect(() => beginPaperAllocation(store, intent, () => nextId)).toThrow('pending allocation');
    await checkPaperAllocationReceipt(store, uuid, async () => ({ status: 'CANCELLED', requestId: uuid }));
    expect(beginPaperAllocation(store, intent, () => nextId).requestId).toBe(nextId);
  });

  it('cannot create an attempt when pending ID storage is unavailable or malformed', () => {
    const store = storage();
    store.setItem(PAPER_ALLOCATION_PENDING_KEY, '{"requestId":"broken"}');
    expect(() => beginPaperAllocation(store, intent, () => uuid)).toThrow('pending allocation');
    store.removeItem(PAPER_ALLOCATION_PENDING_KEY);
    const unavailable = { ...store, setItem: () => { throw new Error('quota'); } };
    expect(() => beginPaperAllocation(unavailable, intent, () => uuid)).toThrow('quota');
  });

  it('scrubs legacy storage and recovers only from its verified owner receipt', async () => {
    const store = storage();
    store.setItem(PAPER_ALLOCATION_PENDING_KEY, JSON.stringify(intent));
    expect(loadPaperAllocation(store)).toBe(uuid);
    expect(store.getItem(PAPER_ALLOCATION_PENDING_KEY)).toBe(uuid);
    expect(() => beginPaperAllocation(store, intent, () => nextId)).toThrow('pending allocation');
    const read = vi.fn().mockResolvedValueOnce({ status: 'UNCONFIRMED', requestId: uuid }).mockResolvedValueOnce({}).mockResolvedValueOnce(readReceipt);
    await expect(checkPaperAllocationReceipt(store, uuid, read)).resolves.toBe('UNCONFIRMED');
    await expect(checkPaperAllocationReceipt(store, uuid, read)).rejects.toThrow('could not be verified');
    expect(loadPaperAllocation(store)).toBe(uuid);
    await expect(checkPaperAllocationReceipt(store, uuid, read)).resolves.toBe('BOOKED');
    expect(read.mock.calls).toEqual([[uuid], [uuid], [uuid]]);
    expect(loadPaperAllocation(store)).toBeNull();
  });

  it('will not clear another pending request from a late receipt or reuse a replaced ID', async () => {
    const store = storage();
    const attempt = beginPaperAllocation(store, intent, () => uuid);
    let release!: (result: unknown) => void;
    const response = new Promise<unknown>(resolve => { release = resolve; });
    const submitted = attempt.submit(() => response);
    store.setItem(PAPER_ALLOCATION_PENDING_KEY, nextId);
    release(receipt);
    await submitted;
    await expect(checkPaperAllocationReceipt(store, uuid, async () => readReceipt)).resolves.toBe('BOOKED');
    expect(loadPaperAllocation(store)).toBe(nextId);
    const send = vi.fn();
    await expect(attempt.submit(send)).rejects.toThrow('changed');
    expect(send).not.toHaveBeenCalled();
  });

  it('releases an unbooked ID only after a matching durable cancellation', async () => {
    const store = storage();
    beginPaperAllocation(store, intent, () => uuid);
    await expect(checkPaperAllocationReceipt(store, uuid, async () => ({ status: 'CANCELLED', requestId: nextId })))
      .rejects.toThrow('could not be verified');
    expect(loadPaperAllocation(store)).toBe(uuid);
    await expect(checkPaperAllocationReceipt(store, uuid, async () => ({ status: 'CANCELLED', requestId: uuid })))
      .resolves.toBe('CANCELLED');
    expect(loadPaperAllocation(store)).toBeNull();
  });
});
