import { ApiError } from './api';

/** Tab-scoped pending PAPER intent only — never a session token, wallet credential, or real transfer. */
export const PAPER_ALLOCATION_PENDING_KEY = 'mia.paper-allocation.pending.v1';
export interface PaperAllocationIntent {
  requestId: string;
  amount: number;
  direction: 'DEPOSIT' | 'WITHDRAW';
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

export function loadPaperAllocation(storage: IntentStorage): PaperAllocationIntent | null {
  const raw = storage.getItem(PAPER_ALLOCATION_PENDING_KEY);
  if (raw === null) return null;
  let data: unknown;
  try { data = JSON.parse(raw); } catch { throw new Error('Invalid pending allocation; reconcile before submitting a new request.'); }
  if (!validInput(data) || !('requestId' in data) || !validId(data.requestId))
    throw new Error('Invalid pending allocation; reconcile before submitting a new request.');
  return { requestId: data.requestId, amount: data.amount, direction: data.direction };
}

function confirmedReceipt(result: unknown, intent: PaperAllocationIntent) {
  if (!result || typeof result !== 'object' || !('allocationReceipt' in result)) return false;
  const receipt = result.allocationReceipt;
  return !!receipt && typeof receipt === 'object' && 'ledgerId' in receipt && 'replayed' in receipt &&
    receipt.ledgerId === 'allocation_' + intent.requestId && typeof receipt.replayed === 'boolean';
}

function definitiveDenial(error: unknown) {
  // Only these exact domain denials establish that the matching request was not booked.
  // Auth failures, generic conflict, unknown server/proxy responses and lost ACKs do not.
  return error instanceof ApiError && (
    (error.status === 409 && error.message === 'Cannot remove more than available paper cash') ||
    (error.status === 400 && ['Paper allocation must be representable in exact positive cash units',
      'Paper allocation exceeds supported cash precision'].includes(error.message))
  );
}

/** Persist BEFORE dispatch. Reuse the server's existing requestId contract, not a second idempotency protocol. */
export async function submitPaperAllocation(
  storage: IntentStorage, input: IntentInput, send: (intent: PaperAllocationIntent) => Promise<unknown>,
  createId: () => string = () => globalThis.crypto.randomUUID(),
): Promise<void> {
  const existing = loadPaperAllocation(storage);
  if (existing && (input.amount !== existing.amount || input.direction !== existing.direction))
    throw new Error('Resolve the pending allocation before changing the amount or direction.');
  if (!validInput(input)) throw new Error('Enter a positive PAPER amount up to 10,000,000.');
  const intent = existing ?? { amount: input.amount, direction: input.direction, requestId: createId() };
  if (!validId(intent.requestId)) throw new Error('Cannot create a secure allocation request identity.');
  storage.setItem(PAPER_ALLOCATION_PENDING_KEY, JSON.stringify(intent));
  let result: unknown;
  try { result = await send(intent); }
  catch (error) {
    if (definitiveDenial(error)) storage.removeItem(PAPER_ALLOCATION_PENDING_KEY);
    throw error;
  }
  if (!confirmedReceipt(result, intent)) throw new Error('Allocation receipt unconfirmed. Retry the same request to reconcile.');
  storage.removeItem(PAPER_ALLOCATION_PENDING_KEY);
}
