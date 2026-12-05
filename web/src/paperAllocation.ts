/** Tab-scoped lookup identity for the canonical PAPER receipt. The browser stores only this ID. */
export const PAPER_ALLOCATION_PENDING_KEY = 'mia.paper-allocation.pending.v1';
export type PaperAllocationIntent = Readonly<{
  requestId: string; amount: number; direction: 'DEPOSIT' | 'WITHDRAW';
}>;
export interface PaperAllocationAttempt extends PaperAllocationIntent {
  submit(send: (intent: PaperAllocationIntent) => Promise<unknown>): Promise<void>;
}
type IntentInput = Omit<PaperAllocationIntent, 'requestId'>;
type IntentStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const validInput = (value: unknown): value is IntentInput => {
  if (!value || typeof value !== 'object') return false;
  const { amount, direction } = value as Partial<IntentInput>;
  return typeof amount === 'number' && Number.isFinite(amount) && amount > 0 && amount <= 10_000_000 &&
    (direction === 'DEPOSIT' || direction === 'WITHDRAW');
};
const validId = (id: unknown): id is string => typeof id === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);

export function loadPaperAllocation(storage: IntentStorage): string | null {
  const raw = storage.getItem(PAPER_ALLOCATION_PENDING_KEY);
  if (raw === null) return null;
  if (validId(raw)) return raw;
  let data: unknown;
  try { data = JSON.parse(raw); } catch { throw new Error('Invalid pending allocation; reconcile before submitting a new request.'); }
  if (!data || typeof data !== 'object' || !('requestId' in data) || !validId(data.requestId))
    throw new Error('Invalid pending allocation; reconcile before submitting a new request.');
  // Upgrade an older tab by retaining the lookup key alone. The stored amount cannot authorize a retry.
  storage.setItem(PAPER_ALLOCATION_PENDING_KEY, data.requestId);
  return data.requestId;
}

function receiptOf(result: unknown): unknown {
  return result && typeof result === 'object' && 'allocationReceipt' in result ? result.allocationReceipt : undefined;
}

function matchesReceipt(receipt: unknown, requestId: string): receipt is { ledgerId: string; replayed?: unknown } {
  return !!receipt && typeof receipt === 'object' && 'ledgerId' in receipt && receipt.ledgerId === 'allocation_' + requestId;
}

function clearIfCurrent(storage: IntentStorage, requestId: string) {
  if (storage.getItem(PAPER_ALLOCATION_PENDING_KEY) === requestId) storage.removeItem(PAPER_ALLOCATION_PENDING_KEY);
}

/** Record the ID before dispatch. Only the original in-memory attempt retains the exact inputs for a retry. */
export function beginPaperAllocation(
  storage: IntentStorage, input: IntentInput,
  createId: () => string = () => globalThis.crypto.randomUUID(),
): PaperAllocationAttempt {
  if (loadPaperAllocation(storage) !== null) throw new Error('Check the pending allocation receipt before starting a new request.');
  if (!validInput(input)) throw new Error('Enter a positive PAPER amount up to 10,000,000.');
  const requestId = createId();
  if (!validId(requestId)) throw new Error('Cannot create a secure allocation request identity.');
  const intent = Object.freeze({ amount: input.amount, direction: input.direction, requestId });
  storage.setItem(PAPER_ALLOCATION_PENDING_KEY, requestId);
  return Object.freeze({ ...intent, async submit(send: (intent: PaperAllocationIntent) => Promise<unknown>) {
    if (storage.getItem(PAPER_ALLOCATION_PENDING_KEY) !== requestId)
      throw new Error('The pending PAPER allocation changed. Check its receipt before submitting again.');
    const receipt = receiptOf(await send(intent));
    if (!matchesReceipt(receipt, requestId) || typeof receipt.replayed !== 'boolean')
      throw new Error('Allocation receipt unconfirmed. Check the recorded receipt.');
    clearIfCurrent(storage, requestId);
  } });
}

export async function checkPaperAllocationReceipt(
  storage: IntentStorage, requestId: string, read: (requestId: string) => Promise<unknown>,
): Promise<'BOOKED' | 'CANCELLED' | 'UNCONFIRMED'> {
  if (!validId(requestId)) throw new Error('The pending PAPER request identity is unverified.');
  const result = await read(requestId);
  if (result && typeof result === 'object' && 'status' in result) {
    if (result.status === 'BOOKED' && matchesReceipt(result, requestId)) {
      clearIfCurrent(storage, requestId);
      return 'BOOKED';
    }
    if ('requestId' in result && result.requestId === requestId) {
      if (result.status === 'UNCONFIRMED') return 'UNCONFIRMED';
      if (result.status === 'CANCELLED') {
        clearIfCurrent(storage, requestId);
        return 'CANCELLED';
      }
    }
  }
  throw new Error('The PAPER allocation receipt could not be verified.');
}
