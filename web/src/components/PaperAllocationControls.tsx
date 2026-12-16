import { useEffect, useRef, useState } from 'react';
import { api, fmt } from '../api';
import { ErrorLine } from '../ui';
import {
  beginPaperAllocation, checkPaperAllocationReceipt, loadPaperAllocation,
  type PaperAllocationAttempt, type PaperAllocationIntent,
} from '../paperAllocation';

function restorePending(): { requestId: string | null; error: string | null } {
  try { return { requestId: loadPaperAllocation(window.sessionStorage), error: null }; }
  catch { return { requestId: null, error: 'Pending PAPER allocation cannot be read. Reconcile the account before submitting again.' }; }
}

/** Only this mounted control may resend its original intent. Reloaded controls recover by receipt. */
export function PaperAllocationControls({ reload }: { reload: () => void }) {
  const [pending, setPending] = useState<ReturnType<typeof restorePending> | null>(null);
  const [attempt, setAttempt] = useState<PaperAllocationAttempt | null>(null);
  const [amount, setAmount] = useState('10000');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const active = useRef(false);

  useEffect(() => { setPending(restorePending()); }, []);

  const retry = attempt && attempt.requestId === pending?.requestId ? attempt : null;
  const canSubmit = pending !== null && !pending.error && (!pending.requestId || retry !== null) && !busy;

  async function perform(work: () => Promise<void>) {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The PAPER allocation could not be confirmed.');
    } finally {
      const restored = restorePending();
      setPending(restored);
      setAttempt(current => current?.requestId === restored.requestId ? current : null);
      active.current = false;
      setBusy(false);
    }
  }

  function submit(direction: PaperAllocationIntent['direction']) {
    if (!canSubmit || (retry && retry.direction !== direction)) return;
    void perform(async () => {
      const current = retry ?? beginPaperAllocation(window.sessionStorage, { amount: Number(amount), direction });
      setAttempt(current);
      await current.submit(intent => api('/api/bot/allocation', { body: intent }));
      setNotice('PAPER allocation receipt confirmed.');
      reload();
    });
  }

  function resolveReceipt(cancel: boolean) {
    const requestId = pending?.requestId;
    if (!requestId || busy || active.current) return;
    if (cancel && !window.confirm('Cancel this PAPER allocation if the ledger has no booking?')) return;
    void perform(async () => {
      const path = `/api/bot/allocation/${encodeURIComponent(requestId)}`;
      const result = await checkPaperAllocationReceipt(window.sessionStorage, requestId, () => cancel
        ? api(`${path}/finalize`, { body: {} }) : api(path));
      if (result === 'BOOKED') {
        setNotice('PAPER allocation receipt confirmed.');
        reload();
      } else if (result === 'CANCELLED') {
        setNotice('Pending PAPER allocation cancelled.');
      } else {
        setNotice('No verified receipt yet. The request may still be in progress.');
      }
    });
  }

  return <>
    <div className="row" aria-busy={busy}>
      <input type="number" min="1" max="10000000" value={pending?.requestId && !retry ? '' : amount}
        disabled={!canSubmit || !!pending?.requestId}
        onChange={e => setAmount(e.target.value)} style={{ width: 140 }} aria-label="Amount" />
      <button type="button" className="primary" disabled={!canSubmit || retry?.direction === 'WITHDRAW'} onClick={() => submit('DEPOSIT')}>
        {retry?.direction === 'DEPOSIT' ? 'Retry allocation' : 'Allocate'}
      </button>
      <button type="button" disabled={!canSubmit || retry?.direction === 'DEPOSIT'} onClick={() => submit('WITHDRAW')}>
        {retry?.direction === 'WITHDRAW' ? 'Retry removal' : 'Remove'}
      </button>
      {pending?.requestId && <>
        <button type="button" disabled={busy} onClick={() => resolveReceipt(false)}>Check receipt</button>
        <button type="button" disabled={busy} onClick={() => resolveReceipt(true)}>Cancel unbooked request</button>
      </>}
    </div>
    {pending?.requestId && <p className="hint warn" role="status">
      Awaiting a verified PAPER allocation receipt{retry ? ` for ${fmt.usd(retry.amount)}.` : '.'} {notice ?? 'Check the receipt before making another request.'}
    </p>}
    {!pending?.requestId && notice && <p className="hint" role="status">{notice}</p>}
    <ErrorLine e={pending?.error ?? error} />
  </>;
}
