import { useState, type FormEvent } from 'react';
import { api } from '../api';

/** Server reply to the begin step. The secret is shown once and lives only in component state. */
export type EnrollmentBegin = { ok: true; secret: string; otpauth: string; expiresInSec: number };

/** The server derives and enforces MFA state. These calls only submit codes; the browser never decides the outcome. */
export const beginFirstEnrollment = (enrollCode: string) =>
  api<EnrollmentBegin>('/api/auth/mfa/enroll', { body: { step: 'begin', enrollCode: enrollCode.trim() } });
export const beginReplacement = (otp: string) =>
  api<EnrollmentBegin>('/api/auth/mfa/enroll', { body: { step: 'begin', otp } });
export const confirmEnrollment = (otp: string) =>
  api<{ ok: true; enrolled: true }>('/api/auth/mfa/enroll', { body: { step: 'confirm', otp } });
export const verifySession = (otp: string) =>
  api<{ ok: true; verified: true }>('/api/auth/mfa/verify', { body: { otp } });

const OTP_PATTERN = /^\d{6}$/;

/** Maps a failed request to owner-facing text. The server message is shown; 429 adds a wait hint. */
export function mfaErrorMessage(cause: unknown): string {
  if (!(cause instanceof Error)) return 'Authenticator request failed.';
  const { status, retryAfterSeconds } = cause as Error & { status?: number; retryAfterSeconds?: number };
  if (status === 429) {
    const wait = retryAfterSeconds ? ` Try again in ${retryAfterSeconds} seconds.` : ' Wait a moment and try again.';
    return `Too many attempts. ${cause.message}${wait}`;
  }
  return cause.message;
}

function OtpField({ id, label, value, onChange }: { id: string; label: string; value: string; onChange: (value: string) => void }) {
  return <label className="col" htmlFor={id}>{label}
    <input id={id} className="mono" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6}
      value={value} onChange={event => onChange(event.target.value.replace(/\D/g, '').slice(0, 6))} required />
  </label>;
}

type Pending = { secret: string; otpauth: string; expiresInSec: number; replacing: boolean };

/**
 * Owner authenticator (TOTP) card. `enrolled` and `verified` come from the server's auth state. After a successful
 * confirm or verify the parent reloads that state, so this component never infers verification on its own.
 */
export function AuthenticatorSetup({ enrolled, verified, onChanged }: {
  enrolled: boolean; verified: boolean; onChanged?: () => void;
}) {
  const [enrollCode, setEnrollCode] = useState('');
  const [otp, setOtp] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const reset = () => { setPending(null); setReplacing(false); setEnrollCode(''); setOtp(''); };
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try { await action(); } catch (cause) { setError(mfaErrorMessage(cause)); } finally { setBusy(false); }
  };

  const begin = (event: FormEvent) => {
    event.preventDefault();
    const isReplacement = enrolled;
    if (isReplacement ? !OTP_PATTERN.test(otp) : enrollCode.trim().length === 0) return;
    void run(async () => {
      const reply = isReplacement ? await beginReplacement(otp) : await beginFirstEnrollment(enrollCode);
      setPending({ secret: reply.secret, otpauth: reply.otpauth, expiresInSec: reply.expiresInSec, replacing: isReplacement });
      setEnrollCode(''); setOtp('');
    });
  };
  const confirm = (event: FormEvent) => {
    event.preventDefault();
    if (!OTP_PATTERN.test(otp)) return;
    void run(async () => {
      await confirmEnrollment(otp);
      reset();
      setNotice('Authenticator enrolled.');
      onChanged?.();
    });
  };
  const verify = (event: FormEvent) => {
    event.preventDefault();
    if (!OTP_PATTERN.test(otp)) return;
    void run(async () => {
      await verifySession(otp);
      reset();
      setNotice('Session verified.');
      onChanged?.();
    });
  };

  const status = <>
    {error && <div className="banner stale" role="alert">{error}</div>}
    {notice && <span className="hint" role="status">{notice}</span>}
  </>;

  let body;
  if (pending) {
    body = <form className="col" onSubmit={confirm}>
      <p className="hint">Add this key to your authenticator app, then enter the 6-digit code it shows. The key is shown once and expires in about {Math.round(pending.expiresInSec / 60)} minutes.</p>
      <div className="row"><strong>Secret key</strong><span className="mono" data-testid="mfa-secret">{pending.secret}</span></div>
      <div className="row"><strong>Setup link</strong><span className="mono" style={{ overflowWrap: 'anywhere' }}>{pending.otpauth}</span></div>
      <OtpField id="mia-mfa-confirm" label={pending.replacing ? 'Code from your new device' : 'Authenticator code'} value={otp} onChange={setOtp} />
      {status}
      <div className="row">
        <button type="submit" className="primary" disabled={busy || !OTP_PATTERN.test(otp)}>{busy ? 'Confirming…' : 'Confirm authenticator'}</button>
        <button type="button" className="ghost" onClick={() => { reset(); setError(''); }} disabled={busy}>Cancel</button>
      </div>
    </form>;
  } else if (!enrolled) {
    body = <form className="col" onSubmit={begin}>
      <p className="hint">First setup needs a one-time setup code from the MIA operator. Enter it here to receive a key for your authenticator app.</p>
      <label className="col" htmlFor="mia-mfa-enroll-code">Operator setup code
        <input id="mia-mfa-enroll-code" className="mono" autoComplete="off" autoCapitalize="characters" spellCheck={false}
          value={enrollCode} onChange={event => setEnrollCode(event.target.value)} required />
      </label>
      {status}
      <button type="submit" className="primary" disabled={busy || enrollCode.trim().length === 0}>{busy ? 'Checking…' : 'Start setup'}</button>
    </form>;
  } else {
    body = <div className="col">
      {verified ? <p role="status"><strong>Verified for this session</strong></p> : replacing ? null : <form className="col" onSubmit={verify}>
        <p className="hint">Enter the 6-digit code from your authenticator app to verify this session.</p>
        <OtpField id="mia-mfa-verify" label="Authenticator code" value={otp} onChange={setOtp} />
        <button type="submit" className="primary" disabled={busy || !OTP_PATTERN.test(otp)}>{busy ? 'Verifying…' : 'Verify session'}</button>
      </form>}
      {replacing ? <form className="col" onSubmit={begin}>
        <p className="hint">Enter a current code to start replacing your authenticator. You will then confirm with a code from the new device.</p>
        <OtpField id="mia-mfa-replace" label="Current authenticator code" value={otp} onChange={setOtp} />
        <div className="row">
          <button type="submit" className="ghost" disabled={busy || !OTP_PATTERN.test(otp)}>{busy ? 'Checking…' : 'Begin replacement'}</button>
          <button type="button" className="ghost" onClick={() => { setReplacing(false); setOtp(''); setError(''); }} disabled={busy}>Cancel</button>
        </div>
      </form> : <button type="button" className="ghost" onClick={() => { setReplacing(true); setOtp(''); setError(''); setNotice(''); }}>Replace authenticator</button>}
      {status}
    </div>;
  }

  return <section className="card" aria-labelledby="mia-mfa-heading"><div className="hd"><h2 id="mia-mfa-heading">Authenticator app</h2></div>
    <div className="bd col">{body}</div></section>;
}
