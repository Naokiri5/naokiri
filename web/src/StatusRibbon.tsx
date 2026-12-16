import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { streamState } from './api';
import { deriveStatus, type RibbonModel, type ShellDto } from './status';

export interface ShellState { data: ShellDto | null; requestedAt: number | null; error: string | null; reload: () => void }

const identityStatus: RibbonModel = {
  stale: false,
  lastConfirmedAgo: null,
  segments: [
    { id: 'mode', label: 'Paper', value: 'PAPER LOCKED', tone: 'locked', detail: 'Paper execution stays locked until a BrainOS engine is connected to this site.', to: '/autopilot' },
    { id: 'live', label: 'Live', value: 'LOCKED', tone: 'locked', detail: 'Real-money execution is locked.', to: '/settings#settings-guardian' },
    { id: 'data', label: 'BrainOS', value: 'UNAVAILABLE', tone: 'unknown', detail: 'BrainOS runs in the MIA engine, which this site is not connected to yet. Sign-in works; market data, research and paper sessions need the engine.', to: '/autopilot' },
    { id: 'link', label: 'Owner', value: 'VERIFIED', tone: 'ok', detail: 'MIA verified the owner session.', to: '/security' },
  ],
};

/** Ticks once a second inside the component that uses it, so ages advance without re-rendering the whole shell. */
export function useRibbon(shell: ShellState, identityOnly = false): RibbonModel {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    if (identityOnly) return;
    const timer = window.setInterval(() => setNow(performance.now()), 1000);
    return () => clearInterval(timer);
  }, [identityOnly]);
  if (identityOnly) return identityStatus;
  return deriveStatus({ shell: shell.data, requestedAt: shell.requestedAt, error: shell.error, streamConnected: streamState.connected, now });
}

/** Persistent header ribbon: mode, live lock, market data, engine, risk and server link. Each segment opens its source page. */
export function StatusRibbon({ shell, identityOnly = false }: { shell: ShellState; identityOnly?: boolean }) {
  const nav = useNavigate(); const model = useRibbon(shell, identityOnly); const s = shell.data;
  const modeCls = !s || model.stale ? 'UNKNOWN' : s.control?.emergency ? 'EMERGENCY' : s.control?.pausedNewOrders ? 'PAUSED' : s.mode === 'OBSERVE' ? 'READ-ONLY' : 'PAPER';
  return <div className="ribbon" role="group" aria-label="Autopilot status">
    {model.segments.map((g) => <button key={g.id} type="button" className={`seg t-${g.tone}`} data-seg={g.id} data-tone={g.tone} title={g.detail}
      aria-label={`${g.label}: ${g.value}. ${g.detail}`} onClick={() => (g.to ? nav(g.to) : shell.reload())}>
      {g.id === 'mode' ? <span className={`mode ${modeCls}`} data-m={s?.display}>{g.value}</span>
        : <><span className={`dot ${g.tone}`} aria-hidden /><span className="k">{g.label}</span><span className="v">{g.value}</span></>}
    </button>)}
  </div>;
}

/** Shown while the last good status is older than the stale window. The alert text is stable; the ticking age sits outside it. */
export function StaleBanner({ shell }: { shell: ShellState }) {
  const model = useRibbon(shell);
  if (!model.stale) return null;
  return <div className="banner stale"><span role="alert">Lost contact with the MIA server. Everything on screen may be out of date until the link recovers.</span>
    <span>Status last confirmed {model.lastConfirmedAgo ? `${model.lastConfirmedAgo} ago` : 'never'}.</span></div>;
}
