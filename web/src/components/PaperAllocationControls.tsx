import { useRef, useState } from 'react';
import { api, fmt } from '../api';
import { Action } from '../ui';
import { loadPaperAllocation, submitPaperAllocation, type PaperAllocationIntent } from '../paperAllocation';

function restorePending(): { intent: PaperAllocationIntent | null; error: string | null } {
  try { return { intent: loadPaperAllocation(window.sessionStorage), error: null }; }
  catch { return { intent: null, error: 'Pending PAPER allocation cannot be read. Reconcile the account before submitting again.' }; }
}

/** One active intent across the two buttons. A failed or lost response may only be retried unchanged. */
export function PaperAllocationControls({ reload }: { reload: () => void }) {
  const [pending, setPending] = useState(restorePending);
  const [amount, setAmount] = useState(() => String(pending.intent?.amount ?? 10_000));
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  async function submit(direction: PaperAllocationIntent['direction']) {
    if (active.current) throw new Error('A PAPER allocation request is already in progress.');
    active.current = true;
    setBusy(true);
    try {
      await submitPaperAllocation(window.sessionStorage, { amount: Number(amount), direction },
        intent => api('/api/bot/allocation', { body: intent }));
      reload();
    } finally {
      setPending(restorePending());
      active.current = false;
      setBusy(false);
    }
  }
  return <>
    <div className="row">
      <input type="number" min="1" max="10000000" value={amount} disabled={busy || !!pending.intent || !!pending.error}
        onChange={e => setAmount(e.target.value)} style={{ width: 140 }} aria-label="Amount" />
      <Action className="primary" label={pending.intent?.direction === 'DEPOSIT' ? 'Retry allocation' : 'Allocate'}
        disabled={busy || !!pending.error || pending.intent?.direction === 'WITHDRAW'} run={() => submit('DEPOSIT')} />
      <Action label={pending.intent?.direction === 'WITHDRAW' ? 'Retry removal' : 'Remove'}
        disabled={busy || !!pending.error || pending.intent?.direction === 'DEPOSIT'} run={() => submit('WITHDRAW')} />
    </div>
    {pending.intent && <div className="hint warn" role="status">
      Awaiting confirmed receipt for {pending.intent.direction.toLowerCase()} of {fmt.usd(pending.intent.amount)} in simulated funds.
      Retry the same request; a new request is disabled until this one is reconciled.
    </div>}
    {pending.error && <div className="err" role="alert">{pending.error}</div>}
  </>;
}
