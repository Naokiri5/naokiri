import { useWorkspacePreferences } from '../../workspacePreferences';
import { Component, lazy, Suspense, useCallback, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { fmt, streamState } from '../../api';
import { Icon } from '../../brand';
import type { usePaperSessionObservation } from '../../paperSessionObservation';
import { presentProtection } from '../../protectionPresentation';
import { useRibbon, type ShellState } from '../../StatusRibbon';
import { Badge, Card } from '../../ui';
import { mapJoeState, type JoeState } from './JoeStateMapper';
import { JoeFallback } from './JoeFallback';
import type { MonitorId } from './studio';

// Each local retry creates a new lazy type so React can call the loader again.
const createScene = () => lazy(() => import('./TraderJoeScene'));

const MONITORS: Record<MonitorId, { to: string; label: string }> = {
  decisions: { to: '/ditas', label: 'Decision records' },
  market: { to: '/terminal', label: 'Market terminal' },
  portfolio: { to: '/smart-portfolio', label: 'Portfolio' },
};
const WORKSPACES = [
  { to: '/autopilot', label: 'Session readiness' },
  ...Object.values(MONITORS),
  { to: '/risk', label: 'Risk Center' },
];
const STATE_LABELS: Record<JoeState, { label: string; tone: string }> = {
  STANDBY: { label: 'Standby', tone: 'b-neutral' }, LISTENING: { label: 'Listening', tone: 'b-info' },
  TYPING: { label: 'Answering', tone: 'b-info' }, SCANNING: { label: 'Scan completed', tone: 'b-info' },
  RESEARCHING: { label: 'Decision recorded', tone: 'b-info' }, MONITORING: { label: 'Session running', tone: 'b-good' },
  RISK_ALERT: { label: 'Risk attention', tone: 'b-warn' }, REJECTION: { label: 'Candidate rejected', tone: 'b-neutral' },
  RECOVERING: { label: 'Session recovering', tone: 'b-info' }, DISCONNECTED: { label: 'Data disconnected', tone: 'b-warn' },
  POSITION_REVIEW: { label: 'Position closed', tone: 'b-info' }, SESSION_CLOSING: { label: 'Session closing', tone: 'b-warn' },
  SYSTEM_ERROR: { label: 'Status unavailable', tone: 'b-warn' },
};
const PREF_KEY = 'mia-joe-3d';

/** 3D is on by default only where it is likely to run smoothly; the owner's explicit choice always wins. */
function default3d(): boolean {
  try {
    const stored = localStorage.getItem(PREF_KEY);
    if (stored === 'on' || stored === 'off') return stored === 'on';
  } catch { /* storage can be blocked */ }
  if (typeof matchMedia === 'function' && matchMedia('(max-width: 760px)').matches) return false;
  const nav = navigator as Navigator & { connection?: { saveData?: boolean } };
  if (nav.connection?.saveData || (nav.hardwareConcurrency ?? 4) <= 2) return false;
  return webglAvailable();
}

/** Probe once per page load and release the probe context at once: browsers cap live WebGL contexts. */
let webglProbe: boolean | null = null;
function webglAvailable(): boolean {
  if (webglProbe !== null) return webglProbe;
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    webglProbe = !!gl;
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  } catch { webglProbe = false; }
  return webglProbe;
}

class SceneBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

function StudioStill({ caption }: { caption?: string }) {
  return <div className="mia-joe-stage"><JoeFallback caption={caption} /></div>;
}

function SceneRecovery({ loadFailed = false, onRetry }: { loadFailed?: boolean; onRetry: () => void }) {
  return <>
    <StudioStill />
    <div className="mia-joe-scene-recovery">
      <p className="hint" role="alert">{loadFailed ? 'The 3D studio is unavailable.' : '3D view unavailable on this device.'}</p>
      <div>
        <button type="button" className="sm" onClick={onRetry}>Retry 3D</button>
        {loadFailed && <button type="button" className="sm ghost" onClick={() => window.location.reload()}>Reload MIA</button>}
      </div>
    </div>
  </>;
}

function StudioStage({ state, reducedMotion, onMonitor, focusViewToggle }: {
  state: JoeState; reducedMotion: boolean; onMonitor: (id: MonitorId) => void; focusViewToggle: () => void;
}) {
  const [{ key, Scene }, setAttempt] = useState(() => ({ key: 0, Scene: createScene() }));
  const [deviceFailed, setDeviceFailed] = useState(false);
  const onFailure = useCallback(() => setDeviceFailed(true), []);
  const retry = () => {
    focusViewToggle();
    setDeviceFailed(false);
    setAttempt((attempt) => ({ key: attempt.key + 1, Scene: createScene() }));
  };

  return <SceneBoundary key={key} fallback={<SceneRecovery loadFailed onRetry={retry} />}>
    {deviceFailed ? <SceneRecovery onRetry={retry} /> : <Suspense fallback={<StudioStill caption="Loading the 3D studio…" />}>
      <div className="mia-joe-stage"><Scene state={state} reducedMotion={reducedMotion} onMonitor={onMonitor} onFailure={onFailure} /></div>
    </Suspense>}
  </SceneBoundary>;
}

/** The studio shows workspace observations. Each 3D monitor also has an accessible workspace link. */
export function TraderJoeStudio({ shell, chat, identityOnly = false, observation }: {
  shell: ShellState; chat: 'idle' | 'composing' | 'waiting'; identityOnly?: boolean;
  observation: Pick<ReturnType<typeof usePaperSessionObservation>, 'snapshot' | 'protectionCurrent' | 'status' | 'data'>;
}) {
  const ribbon = useRibbon(shell, identityOnly);
  const [show3d, setShow3d] = useState(default3d);
  const viewToggle = useRef<HTMLButtonElement>(null);
  const { reducedMotion } = useWorkspacePreferences();
  const nav = useNavigate();
  const protection = presentProtection(observation, !identityOnly);
  const snapshot = identityOnly ? null : observation.snapshot;
  const sessionState = snapshot?.session?.state ?? (snapshot && observation.data?.state === 'CLOSED' ? 'CLOSED' : null);

  const view = mapJoeState({
    shell: shell.data, shellUnavailable: identityOnly || ribbon.stale || !!shell.error, streamConnected: !identityOnly && streamState.connected,
    sessionState, runtimeCurrent: !!snapshot?.runtimeGeneration, protectionBlocked: protection.kind === 'blocked', chat,
  });
  const label = STATE_LABELS[view.state];
  const toggle = () => setShow3d((on) => {
    try { localStorage.setItem(PREF_KEY, on ? 'off' : 'on'); } catch { /* preference is per-visit only */ }
    return !on;
  });

  return <section className="mia-joe-studio" aria-label="Trader Joe studio" data-state={view.state}>
    <Card className="mia-joe-studio-panel">
      <div className="mia-joe-studio-heading">
        <h2>Studio</h2>
        <button ref={viewToggle} type="button" className="sm ghost" onClick={toggle} aria-pressed={show3d}>
          {show3d ? 'Use still image' : 'Show 3D studio'}
        </button>
      </div>
      {show3d ? <StudioStage state={view.state} reducedMotion={reducedMotion}
        onMonitor={(m) => nav(MONITORS[m].to)} focusViewToggle={() => viewToggle.current?.focus()} /> : <StudioStill />}
      <div className="mia-joe-studio-status" role="status">
        <Badge v={label.label} tone={label.tone} />
        <p>{view.caption}</p>
      </div>
      <div className="mia-joe-protection" role="group" aria-label="Position protection" aria-live="polite">
        <h3>Position protection</h3>
        <Badge v={protection.title} tone={protection.kind === 'current' ? 'b-good' : protection.kind === 'blocked' ? 'b-warn' : 'b-neutral'} />
        <p>{protection.detail}</p>
        {protection.historicalCompletionAt !== null && <p>Last completed pass (historical) <time
          dateTime={new Date(protection.historicalCompletionAt).toISOString()}>{fmt.time(protection.historicalCompletionAt)}</time></p>}
      </div>
      <nav className="mia-joe-workspace-links" aria-label="Related workspaces">
        <h3>Related workspaces</h3>
        <ul>{WORKSPACES.map(({ to, label }) => <li key={to}><Link to={to}>
          {label} <Icon name="chevron" size={13} />
        </Link></li>)}</ul>
      </nav>
    </Card>
  </section>;
}
