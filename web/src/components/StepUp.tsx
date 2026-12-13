import { authInfo } from '../api';

export const StepUp = ({ value, onChange }: { value: string; onChange: (v: string) => void }) =>
  authInfo.mode === 'privy'
    ? <input type="text" inputMode="numeric" pattern="[0-9]*" maxLength={6} placeholder="Six-digit authenticator code" value={value} onChange={(e) => onChange(e.target.value)} autoComplete="one-time-code" aria-label="Authenticator step-up code" />
    : <input type="password" placeholder="Owner passphrase (step-up)" value={value} onChange={(e) => onChange(e.target.value)} autoComplete="current-password" aria-label="Owner passphrase for step-up authentication" />;
