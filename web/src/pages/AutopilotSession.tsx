import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, authInfo, fmt, useApi } from '../api';
import { Icon } from '../brand';
import { Badge, Card, Empty, ErrorLine, Freshness, Meter, Modal } from '../ui';
import { SwipeAuthorize } from '../components/authorization/SwipeAuthorize';
import { useRibbon, type ShellState } from '../StatusRibbon';
import { paperObservationRemainingMs, readPaperSessionSnapshot, type PaperSessionSnapshot } from '../paperSessionSnapshot';
import { canReviewPaperAction, observePaperAction, paperActionAcknowledged, type PaperSessionAction, type PaperSessionCommand } from '../paperSessionAction';

export type Mind = 'FAST' | 'DEEP';
export type Environment = 'PAPER' | 'LIVE';
type Check = {
  id: string;
  label: string;
  status: 'PASS' | 'BLOCKED' | 'UNVERIFIED' | 'INFO';
  detail: string;
  observedAt?: number;
};
type Preflight = {
  schemaVersion: 'mia.session.preflight.v1';
  checkedAt: number;
  mind: Mind;
  environment: Environment;
  state: 'PREFLIGHT' | 'EMERGENCY';
  canRun: boolean;
  canClose: boolean;
  checks: Check[];
};
/** The owner's persisted trading mandate, as reported by the server. The server enforces it at the OMS. */
type Mandate = {
  market_scope: 'BINANCE_SPOT' | 'SOLANA_MEMECOIN' | 'FUTURES';
  capital_ceiling: number;
  risk_policy_version: number;
  authorized_at: number;
  expires_at: number;
  openExposure: number | null;
  realizedLoss: number | null;
  capitalInUse: number | null;
  verified?: boolean;
  expired: boolean;
};
type PaperSpotPreflight = Pick<Preflight, 'canRun' | 'canClose' | 'checks'> & {
  state: string;
  mandate?: Mandate | null;
  authorization?: { maxCapital: number; minDurationHours: number; maxDurationHours: number };
  snapshot?: unknown;
};
type PaperSoakTelemetry = {
  schemaVersion: 'mia.paper-soak.telemetry.v1';
  environment: 'PAPER';
  sessionState: string | null;
  capturedAt: number;
  status: 'DISABLED' | 'NO_ACTIVE_SESSION' | 'MANDATE_TOO_SHORT' | 'NO_RECENT_SAMPLE' |
    'UNVERIFIED_SAMPLE' | 'UNHEALTHY_SAMPLE' | 'STALE_SAMPLE' | 'RECORDED_SAMPLE';
  detail: string;
  latestObservationAt: number | null;
  recordedSampleHealthy: boolean | null;
  sessionAgeAtObservationMs: number | null;
  targetObservationHours: number;
  targetVerifiedClosedTrades: number;
  continuousOperatingHours: null;
  verifiedClosedTradeCount: null;
  independentWatchdogUptimeBps: null;
  zeroDriftVerified: null;
  certified: false;
  liveAllowed: false;
};
type PreflightView = { preflight: Preflight | null; error: string | null; reload: () => Promise<void> | void };

const paperSessionLabels: Record<string, string> = {
  RUNNING: 'Paper session running',
  RECOVERING_ON_BOOT: 'Paper session recovering',
  ENTRY_SUSPENDED_RISK_HALT: 'Paper entries suspended',
  CLOSING_DRAINING_ENTRIES: 'Paper session closing',
  EMERGENCY_KILL_SWITCH: 'Emergency stop active',
};
const sessionTopics = ['mode', 'risk', 'health', 'bot', 'position', 'order'];
const researchCheckIds = new Set(['connections', 'market-data', 'brainos-dependencies', 'execution-lane']);
const SESSION_ACTION_TIMEOUT_MS = 12_000;

type ActionReply = { status: 'accepted' | 'uncertain' } | { status: 'denied'; message: string };
type ActionCheck = {
  phase: 'checking' | 'unconfirmed'; action: PaperSessionAction; reply: ActionReply;
  baseline: PaperSessionSnapshot; after: number; requestedByOwner: boolean;
};
type ActionFeedback = ActionCheck | { phase: 'submitting'; action: PaperSessionAction } |
  { phase: 'reviewable'; action: PaperSessionAction; accepted: boolean } |
  { phase: 'observed'; action: PaperSessionAction; accepted: boolean; changedAuthorization: boolean } |
  { phase: 'denied'; action: PaperSessionAction; message: string };

function actionLocked(feedback: ActionFeedback | null): boolean {
  return feedback?.phase === 'submitting' || feedback?.phase === 'checking' || feedback?.phase === 'unconfirmed';
}

function knownActionDenial(failure: unknown): failure is ApiError {
  return failure instanceof ApiError && (failure.status === 401 || failure.status === 403 ||
    (failure.status === 409 && failure.code === 'PAPER_SESSION_VERSION_CHANGED'));
}

/** The session header and timeline share this single owner-authorized request. */
export function usePaperSession(runtimeAccess: boolean, selected: boolean) {
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const attempt = useRef<ActionFeedback | null>(null);
  const post = useRef<AbortController | null>(null);
  const updateFeedback = useCallback((next: ActionFeedback) => {
    attempt.current = next;
    setFeedback(next);
  }, []);
  const actionBusy = feedback?.phase === 'submitting' || feedback?.phase === 'checking';
  const paper = useApi<PaperSpotPreflight>(runtimeAccess && (selected || actionBusy) ? '/api/session/paper-spot' : null,
    { topics: sessionTopics, every: 15_000, isolatePath: true, nonOverlapping: true });
  const [deadlineVersion, expire] = useState(0);
  const hasSnapshot = !!paper.data && Object.hasOwn(paper.data, 'snapshot');
  const snapshot = paper.data && hasSnapshot ? readPaperSessionSnapshot(paper.data.snapshot, paper.data.state) : null;
  const currentData = !paper.error && Array.isArray(paper.data?.checks) ? paper.data : null;
  const isLegacy = !!currentData && !hasSnapshot;
  const now = performance.now();
  const fresh = (expiry: number | null | undefined) => !!snapshot && expiry != null &&
    paperObservationRemainingMs(snapshot.observedAt, expiry, paper.requestedAt, now) > 0;
  const available = !!currentData && !!snapshot && fresh(snapshot.expiresAt);
  const runtimeCurrent = available && fresh(snapshot.runtimeGeneration?.expiresAt);
  const protectionCurrent = runtimeCurrent && fresh(snapshot.protection.expiresAt);
  const readinessCurrent = protectionCurrent && fresh(snapshot.readinessExpiresAt);
  const readinessReason = protectionCurrent ? 'A new readiness observation is required.' : 'A new protection observation is required.';
  const deadline = available && paper.requestedAt !== null ? Math.min(...[
    snapshot.expiresAt, snapshot.readinessExpiresAt, snapshot.protection.expiresAt, snapshot.runtimeGeneration?.expiresAt,
  ].filter((expiry): expiry is number => fresh(expiry))) - snapshot.observedAt + paper.requestedAt : null;

  useEffect(() => {
    if (deadline === null) return;
    const delay = Math.max(0, Math.min(deadline - performance.now(), 2_147_483_647));
    const timer = window.setTimeout(() => expire((version) => version + 1), Math.ceil(delay));
    return () => window.clearTimeout(timer);
  }, [deadline, deadlineVersion]);

  useEffect(() => () => {
    const controller = post.current;
    post.current = null;
    controller?.abort();
  }, []);

  useEffect(() => {
    if (!feedback || (feedback.phase !== 'checking' && feedback.phase !== 'unconfirmed') || feedback.reply.status === 'denied' ||
      !available || paper.requestedAt === null || paper.requestedAt < feedback.after) return;
    if (attempt.current !== feedback) return;
    const accepted = feedback.reply.status === 'accepted';
    const observed = observePaperAction(feedback.action, feedback.baseline, snapshot, accepted);
    if (observed) updateFeedback({ phase: 'observed', action: feedback.action,
      accepted, changedAuthorization: observed === 'authorization-changed' });
    else if (feedback.requestedByOwner && canReviewPaperAction(feedback.baseline, snapshot))
      updateFeedback({ phase: 'reviewable', action: feedback.action, accepted });
  }, [available, feedback, paper.requestedAt, snapshot, updateFeedback]);

  async function checkOutcome(check: ActionCheck) {
    updateFeedback(check);
    await paper.reload();
    if (attempt.current !== check) return;
    updateFeedback(check.reply.status === 'denied'
      ? { phase: 'denied', action: check.action, message: check.reply.message }
      : { ...check, phase: 'unconfirmed' });
  }

  async function submit(command: PaperSessionCommand) {
    const { action } = command;
    if (!runtimeAccess || !selected || !available || actionLocked(attempt.current) ||
      !(action === 'run' ? currentData.canRun && readinessCurrent : currentData.canClose)) return;

    // Revalidate the display deadline at the gesture. The server compares the session version inside the mutation.
    const baseline = snapshot;
    const expiresAt = action === 'run' ? baseline.readinessExpiresAt : baseline.expiresAt;
    if (expiresAt === null || paperObservationRemainingMs(baseline.observedAt, expiresAt, paper.requestedAt, performance.now()) <= 0) return;
    const expectedSessionVersion = baseline.session?.version ?? null;
    if (command.action === 'run' && command.reviewedVersion !== expectedSessionVersion) return;
    const mandate = command.action === 'run'
      ? { password: command.password, capitalCeiling: command.capitalCeiling, durationHours: command.durationHours } : {};
    const body = { ...mandate, expectedSessionVersion };
    updateFeedback({ phase: 'submitting', action });
    const controller = new AbortController();
    post.current = controller;
    const timer = window.setTimeout(() => controller.abort(), SESSION_ACTION_TIMEOUT_MS);
    let reply: ActionReply;
    try {
      const result = await api<unknown>(`/api/session/paper-spot/${action}`, { body, signal: controller.signal });
      reply = { status: paperActionAcknowledged(action, result) ? 'accepted' : 'uncertain' };
    } catch (failure) {
      reply = knownActionDenial(failure) ? { status: 'denied', message: failure.message } : { status: 'uncertain' };
    } finally {
      window.clearTimeout(timer);
    }
    if (post.current !== controller) return;
    post.current = null;
    await checkOutcome({ phase: 'checking', action, reply, baseline, after: performance.now(), requestedByOwner: false });
  }

  return {
    data: isLegacy ? currentData : available ? {
      ...currentData,
      canRun: currentData.canRun && readinessCurrent,
      checks: currentData.checks.map(check => check.status === 'PASS' &&
        ((check.id === 'position-protection' && !protectionCurrent) || (check.id === 'execution-lane' && !readinessCurrent))
        ? { ...check, status: 'UNVERIFIED' as const, detail: readinessReason } : check),
    } : null,
    snapshot: available ? {
      ...snapshot,
      runtimeGeneration: runtimeCurrent ? snapshot.runtimeGeneration : null,
      entry: snapshot.entry.status === 'SESSION_GATE_CLEAR' && !readinessCurrent
        ? { status: 'UNAVAILABLE' as const, reason: readinessReason } : snapshot.entry,
    } : null,
    protectionCurrent,
    status: available ? 'current' as const : isLegacy ? 'legacy' as const :
      currentData && snapshot ? 'stale' as const : paper.error || paper.data ? 'unavailable' as const : 'waiting' as const,
    feedback,
    actionBusy,
    actionLocked: actionLocked(feedback),
    submit,
    checkOutcome: () => {
      const pending = attempt.current;
      if (runtimeAccess && selected && pending?.phase === 'unconfirmed')
        return checkOutcome({ ...pending, phase: 'checking', after: performance.now(), requestedByOwner: true });
    },
    reload: paper.reload,
  };
}
type PaperSessionView = ReturnType<typeof usePaperSession>;

const scopeLabels: Record<Mandate['market_scope'], string> = {
  BINANCE_SPOT: 'Binance spot', SOLANA_MEMECOIN: 'Solana memecoins', FUTURES: 'Perpetual futures',
};
const DURATIONS = [
  { hours: 1, label: '1 hour' }, { hours: 8, label: '8 hours' }, { hours: 24, label: '24 hours' },
  { hours: 72, label: '3 days' }, { hours: 168, label: '7 days' }, { hours: 720, label: '30 days' },
];

const MIND_CARDS: Record<Mind, { icon: 'bolt' | 'layers'; scope: string }> = {
  FAST: {
    icon: 'bolt', scope: 'Solana memecoins',
  },
  DEEP: {
    icon: 'layers', scope: 'Perpetual futures',
  },
};

function usePreflight(mind: Mind, environment: Environment, identityOnly: boolean): PreflightView {
  const { data, error, reload } = useApi<Preflight>(identityOnly ? null : `/api/session/preflight?mind=${mind}&environment=${environment}`,
    { topics: sessionTopics, every: 30_000, isolatePath: true, nonOverlapping: true });
  const preflight = !error && data?.schemaVersion === 'mia.session.preflight.v1'
    && data.mind === mind && data.environment === environment ? data : null;
  return { preflight, error, reload };
}

/** Readiness wording comes only from server checks: a research pathway is never shown as executable. */
function mindReadiness({ preflight, error }: PreflightView) {
  if (error) return { label: 'Readiness unavailable', tone: 'b-warn', detail: 'Refresh checks to try again.' };
  if (!preflight) return { label: 'Checking', tone: 'b-neutral', detail: 'Waiting for server readiness checks.' };
  if (preflight.state === 'EMERGENCY') return { label: 'Emergency stop', tone: 'b-bad', detail: 'New entries are blocked.' };
  if (preflight.canRun) return { label: 'Ready', tone: 'b-good', detail: 'Server checks pass for this pathway.' };
  const research = preflight.checks.find((check) => check.id === 'market-data')?.status === 'PASS';
  const lane = preflight.checks.find((check) => check.id === 'execution-lane');
  return {
    label: lane?.status === 'BLOCKED' ? 'Research only' : 'Not ready',
    tone: 'b-neutral',
    detail: `${research ? 'Research data is current.' : 'Awaiting fresh research data.'} Execution is not certified.`,
  };
}

function MindCard({ mind, selected, view, onSelect, identityOnly }: { mind: Mind; selected: boolean; view: PreflightView; onSelect: () => void; identityOnly: boolean }) {
  const titleId = useId();
  const detailId = useId();
  const card = MIND_CARDS[mind];
  const readiness = identityOnly ? { label: 'Unavailable', tone: 'b-neutral', detail: 'This deployment has no BrainOS research feed.' } : mindReadiness(view);
  return <button type="button" className="mia-mind-card" data-mode={mind.toLowerCase()} aria-pressed={selected}
    aria-labelledby={titleId} aria-describedby={detailId} onClick={onSelect}>
    <span className="mia-mind-name">
      <Icon name={card.icon} size={17} />
      <strong id={titleId}>{mind}</strong>
    </span>
    <span className="mia-mind-scope">{card.scope}</span>
    {!identityOnly && <span className="mia-mind-status" data-tone={readiness.tone}>{readiness.label}</span>}
    <span id={detailId} hidden>{card.scope}. {readiness.label}. {readiness.detail}</span>
  </button>;
}

export function AutopilotSession({ mind, onMindChange, shell, environment, onEnvironmentChange, paper, identityOnly = false }: {
  mind: Mind; onMindChange: (mind: Mind) => void; shell: ShellState; environment: Environment;
  onEnvironmentChange: (environment: Environment) => void; paper: PaperSessionView; identityOnly?: boolean;
}) {
  const environmentDescription = useId();
  const views: Record<Mind, PreflightView> = { FAST: usePreflight('FAST', environment, identityOnly), DEEP: usePreflight('DEEP', environment, identityOnly) };
  return <>
    <div className="card mia-session-panel">
      <div className="mia-environment">
        <div className="mia-segment mia-execution" role="group" aria-label="Execution environment" aria-describedby={environmentDescription}>
          <button type="button" aria-pressed={environment === 'PAPER'} onClick={() => onEnvironmentChange('PAPER')}>
            <Icon name="flask" size={15} /> Paper
          </button>
          <button type="button" aria-pressed={environment === 'LIVE'} onClick={() => onEnvironmentChange('LIVE')}>
            <Icon name="lock" size={15} /> Live locked
          </button>
        </div>
        <span id={environmentDescription} className="hint">
          {environment === 'PAPER' ? 'Binance spot · Simulated funds' : <Link to={identityOnly ? '/settings#settings-guardian' : '/qa'}>View Live readiness</Link>}
        </span>
      </div>
      <SessionPreflight key={environment} mind={mind} environment={environment} view={views[mind]} shell={shell}
        identityOnly={identityOnly} paper={paper} />
    </div>
    <div className="mia-mind-cards" role="group" aria-label="Intelligence view">
      {(['FAST', 'DEEP'] as const).map((value) => <MindCard key={value} mind={value} selected={mind === value}
        view={views[value]} onSelect={() => onMindChange(value)} identityOnly={identityOnly} />)}
    </div>
  </>;
}

function ObservationTime({ at, serverTime }: { at?: number | null; serverTime?: number }) {
  if (typeof at !== 'number' || at <= 0 || serverTime === undefined || at > serverTime) return <>Unavailable</>;
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return <>Unavailable</>;
  return <time dateTime={date.toISOString()}>{fmt.time(at)}</time>;
}

function RuntimeObservations({ shell }: { shell: ShellState }) {
  const ribbon = useRibbon(shell);
  const snapshot = !shell.error && !ribbon.stale && ribbon.lastConfirmedAgo ? shell.data : null;
  return <div className="mia-mandate">
    <p className="hint">Last recorded engine observations</p>
    <dl className="mia-mandate-summary" aria-label="Runtime observations">
      <div><dt>Status last confirmed</dt><dd>{snapshot ? `${ribbon.lastConfirmedAgo} ago` : 'Unavailable'}</dd></div>
      <div><dt>Last completed scan</dt><dd><ObservationTime at={snapshot?.bot.lanes?.scan?.completedAt} serverTime={snapshot?.serverTime} /></dd></div>
      <div><dt>Last completed protection pass</dt><dd><ObservationTime at={snapshot?.bot.lanes?.protection?.completedAt} serverTime={snapshot?.serverTime} /></dd></div>
    </dl>
  </div>;
}

function PaperOperationSummary({ snapshot, protectionCurrent }: { snapshot: PaperSessionSnapshot; protectionCurrent: boolean }) {
  const { session, runtimeGeneration, observedAt, entry, protection, reconciliation } = snapshot;
  const protectionLabel = protection.status === 'CURRENT' ? (protectionCurrent ? 'Current' : 'Observation expired') :
    protection.status === 'BLOCKED' ? 'Unprotected exposure' : protection.status === 'UNVERIFIED' ? 'Unverified' : 'Unavailable';
  return <div className="mia-mandate">
    <dl className="mia-mandate-summary" aria-label="Current PAPER session evidence">
      <div><dt>Session observation</dt><dd><ObservationTime at={observedAt} serverTime={observedAt} /></dd>
        <dd className="hint">{session ? <>PAPER · {session.id} · version {session.version}
          {session.openedVersion !== null && ` · opened at version ${session.openedVersion}`}</> : 'No matching PAPER session in this observation'}
          {runtimeGeneration && ` · runtime generation ${runtimeGeneration.epoch}`}</dd></div>
      <div><dt>Entry eligibility</dt><dd>{entry.status === 'SESSION_GATE_CLEAR' ? 'Session checks clear' :
        entry.status === 'BLOCKED' ? 'New entries blocked' : 'Unavailable'}</dd><dd className="hint">{entry.reason}</dd></div>
      <div><dt>Position protection</dt><dd>{protectionLabel}</dd>
        <dd className="hint">{protection.status === 'CURRENT' && !protectionCurrent ? 'A new protection observation is required.' : protection.reason}</dd>
        <dd className="hint">Last completed pass (historical) <ObservationTime at={protection.lastCompletedAt} serverTime={observedAt} /></dd>
        <dd className="hint"><Link to="/risk">Risk Center</Link></dd></div>
      <div><dt>PAPER account reconciliation</dt><dd>{reconciliation.status === 'RECONCILED' ? 'Reconciled' :
        reconciliation.status === 'MISMATCH' ? 'Reconciliation required' : 'Unavailable'}</dd>
        <dd className="hint">{reconciliation.reason} <Link to="/history">Trading history</Link></dd></div>
    </dl>
  </div>;
}

function MandateSummary({ paper, showProtection }: { paper: PaperSpotPreflight; showProtection: boolean }) {
  const mandate = paper.mandate;
  const protection = paper.checks.find((check) => check.id === 'position-protection');
  if (!mandate || paper.state === 'CLOSED') {
    return <p className="hint mia-mandate-empty">
      No active mandate. Run Session asks you to authorize capital and a duration before MIA may open paper positions.
    </p>;
  }
  return <div className="mia-mandate">
    <dl className="mia-mandate-summary" aria-label="Session mandate">
      <div><dt>Market</dt><dd>{scopeLabels[mandate.market_scope]} · Paper</dd></div>
      <div><dt>Risk policy</dt><dd>Version {mandate.risk_policy_version}</dd></div>
      <div>
        <dt>{mandate.expired ? 'Mandate expired' : 'Mandate expires'}</dt>
        <dd><time dateTime={new Date(mandate.expires_at).toISOString()}>{fmt.time(mandate.expires_at)}</time></dd>
      </div>
      {showProtection && <div><dt>Position protection</dt><dd>{protection ? <Badge v={protection.status} /> : '—'}</dd></div>}
    </dl>
    {mandate.capitalInUse !== null && mandate.verified !== false ? <Meter label="Authorized capital in use" value={mandate.capitalInUse} limit={mandate.capital_ceiling} unit=" USD" /> : <p role="status" className="warn">Session capital cannot be verified; new entries are blocked.</p>}
    <p className="hint mia-mandate-breakdown">
      {fmt.usd(mandate.openExposure)} in open positions · {fmt.usd(mandate.realizedLoss)} net realized loss under this mandate, fees included
    </p>
  </div>;
}

const soakStatusLabels: Record<PaperSoakTelemetry['status'], string> = {
  DISABLED: 'Recording unavailable', NO_ACTIVE_SESSION: 'No active PAPER session', MANDATE_TOO_SHORT: 'Short mandate',
  NO_RECENT_SAMPLE: 'No recent sample', UNVERIFIED_SAMPLE: 'Sample unverified', UNHEALTHY_SAMPLE: 'Unhealthy sample',
  STALE_SAMPLE: 'Sample stale', RECORDED_SAMPLE: 'Recent sample recorded',
};

function PaperSoakSummary({ telemetry, error }: { telemetry: PaperSoakTelemetry | null; error: string | null }) {
  const heading = useId();
  const valid = !error && telemetry?.schemaVersion === 'mia.paper-soak.telemetry.v1' && telemetry.environment === 'PAPER' &&
    telemetry.certified === false && telemetry.liveAllowed === false && telemetry.continuousOperatingHours === null &&
    telemetry.verifiedClosedTradeCount === null && telemetry.independentWatchdogUptimeBps === null && telemetry.zeroDriftVerified === null &&
    Object.hasOwn(soakStatusLabels, telemetry.status);
  const data = valid ? telemetry : null;
  const age = data?.sessionAgeAtObservationMs;
  return <section className="mia-mandate" aria-labelledby={heading}>
    <div className="row between">
      <h3 id={heading}>Prospective PAPER soak</h3>
      <Badge v={data ? soakStatusLabels[data.status] : error ? 'Telemetry unavailable' : 'Waiting for telemetry'}
        tone={data?.status === 'UNHEALTHY_SAMPLE' || data?.status === 'STALE_SAMPLE' || data?.status === 'UNVERIFIED_SAMPLE' || error ? 'b-warn' : 'b-neutral'} />
    </div>
    <p className="hint">{data?.detail ?? 'No qualification sample is available.'} {data && <Freshness at={data.capturedAt} label="Read" />}</p>
    {data && <dl className="mia-mandate-summary" aria-label="PAPER observation evidence">
      <div><dt>Last recorded observation</dt><dd>{data.latestObservationAt !== null
        ? <Freshness at={data.latestObservationAt} label="Recorded" /> : '—'}</dd></div>
      <div><dt>Session age at sample (not uptime)</dt><dd>{typeof age === 'number' && Number.isFinite(age) && age >= 0
        ? `${fmt.num(age / 3_600_000, 2)} h` : '—'}</dd></div>
      <div><dt>Continuous operation</dt><dd>Not verified · {fmt.num(data.targetObservationHours, 0)} h target</dd></div>
      <div><dt>Verified closed trades</dt><dd>Not verified · {fmt.num(data.targetVerifiedClosedTrades, 0)} target</dd></div>
      <div><dt>Independent watchdog uptime</dt><dd>Not verified</dd></div>
      <div><dt>Zero-drift accounting</dt><dd>Not verified</dd></div>
    </dl>}
    <p className="hint">Qualification samples arrive separately from the session timeline. Sample telemetry does not certify continuous operation or authorize trading. <Link to="/qa">View release gates</Link>.</p>
  </section>;
}

function PaperActionStatus({ feedback }: { feedback: ActionFeedback }) {
  const label = feedback.action === 'run' ? 'Run Session' : 'Close Session';
  switch (feedback.phase) {
    case 'submitting': return <p role="status" aria-label="PAPER session action">Submitting {label}…</p>;
    case 'checking':
      if (feedback.reply.status === 'denied') return <ErrorLine e={`${label} denied. ${feedback.reply.message}`} />;
      return <p role="status" aria-label="PAPER session action">
        {feedback.reply.status === 'accepted' && `${label} accepted. `}Checking outcome…
      </p>;
    case 'unconfirmed': return <p role="status" aria-label="PAPER session action">
      {feedback.reply.status === 'accepted' && `${label} accepted. `}The recorded session outcome is unconfirmed.
    </p>;
    case 'reviewable': return <p role="status" aria-label="PAPER session action">
      {feedback.accepted ? `The earlier ${label} was accepted. Its recorded outcome remains unconfirmed. `
        : `The earlier ${label} response remains unconfirmed. `}Review the current session before making a new request.
    </p>;
    case 'denied': return <ErrorLine e={`${label} denied. ${feedback.message}`} />;
    case 'observed': return <p role="status" aria-label="PAPER session action">
      {feedback.changedAuthorization ? 'A different PAPER authorization is current. '
        : 'The recorded PAPER session state was checked. '}
      {feedback.accepted ? (feedback.changedAuthorization ? `The earlier ${label} was accepted.` : `${label} accepted.`)
        : `The ${label} response remains unconfirmed.`}
    </p>;
  }
}

function SessionPreflight({ mind, environment, view, shell, identityOnly, paper }: {
  mind: Mind; environment: Environment; view: PreflightView; shell: ShellState; identityOnly: boolean; paper: PaperSessionView;
}) {
  const headingId = useId();
  const reasonId = useId();
  const capitalHint = useId();
  const [showStepUp, setShowStepUp] = useState(false);
  const [reviewedVersion, setReviewedVersion] = useState<number | null | undefined>(undefined);
  const [credential, setCredential] = useState('');
  const [capital, setCapital] = useState('');
  const [durationHours, setDurationHours] = useState(24);
  const { preflight, error, reload } = view;
  const researchChecks = preflight?.checks.filter(check => environment === 'LIVE' || researchCheckIds.has(check.id));
  const soak = useApi<PaperSoakTelemetry>(!identityOnly && environment === 'PAPER' ? '/api/session/paper-soak' : null,
    { topics: ['bot', 'mode'], every: 30_000, isolatePath: true, nonOverlapping: true });
  const paperState = paper.data;
  const observedSession = paper.snapshot?.session;
  const closedWithHistory = observedSession?.state === 'CLOSED' && observedSession.openedVersion !== null;
  const paperUnavailable = paper.status === 'stale' || paper.status === 'unavailable' || paperState?.state === 'UNAVAILABLE';
  const emergency = preflight?.state === 'EMERGENCY' || paperState?.state === 'EMERGENCY_KILL_SWITCH';
  const paperSessionLabel = paperState && paperSessionLabels[paperState.state];
  const paperBlocker = paperState?.checks.find((check) =>
    (check.status === 'BLOCKED' || check.status === 'UNVERIFIED') &&
    !(paperState.state === 'RUNNING' && check.id === 'session-lifecycle'));
  const title = emergency ? 'Emergency stop active' : environment === 'LIVE' ? 'Live execution locked' :
    paperSessionLabel || (identityOnly ? 'BrainOS runtime awaiting activation' : paperUnavailable ? 'Readiness unavailable' :
      closedWithHistory ? 'Paper session closed' : paper.snapshot && paperState?.canRun ? 'Ready to authorize' :
        paper.status === 'legacy' ? 'Session commands unavailable' : paperBlocker ? 'Paper session blocked' : 'Checking readiness');
  const details = emergency ? 'New entries are blocked. Review position protection in the Risk Center.'
    : environment === 'LIVE' ? 'Real-money execution is locked.'
    : identityOnly ? 'Autonomous Binance spot PAPER operation requires a qualified financial runtime and protection service.'
    : paper.status === 'stale' ? 'The PAPER session observation expired. Refresh checks to try again.'
    : paperState?.state === 'UNAVAILABLE' && paper.snapshot ? paper.snapshot.entry.reason
    : paperUnavailable ? 'Paper session readiness is unavailable. Refresh checks to try again.'
    : paper.status === 'legacy' ? 'Session commands require a current versioned PAPER observation.'
    : paperState?.state === 'CLOSING_DRAINING_ENTRIES' ? 'New entries are blocked while pending work and open positions are reconciled.'
    : paperState?.state === 'RUNNING' && paper.snapshot ? paper.snapshot.entry.reason
    : paperBlocker?.detail ?? (paperState?.state === 'RUNNING'
      ? 'MIA is monitoring Binance spot markets and existing paper positions.'
      : 'Binance spot paper sessions use simulated funds.');
  const commandsAvailable = !identityOnly && environment === 'PAPER' && !!paper.snapshot && !paper.actionLocked;
  const canRun = commandsAvailable && paperState?.canRun === true;
  const canClose = commandsAvailable && paperState?.canClose === true;
  const usesAuthenticator = authInfo.mode === 'privy';
  const maxCapital = paperState?.authorization?.maxCapital ?? 0;
  const capitalValue = Number(capital);
  const capitalValid = capital.trim() !== '' && Number.isFinite(capitalValue) && capitalValue > 0 && capitalValue <= maxCapital;
  const currentVersion = paper.snapshot ? paper.snapshot.session?.version ?? null : undefined;
  const reviewChanged = reviewedVersion !== currentVersion;

  function openStepUp() {
    setReviewedVersion(currentVersion);
    setShowStepUp(true);
  }

  async function changeSession(action: 'run' | 'close') {
    if (action === 'run' ? !canRun || !credential || !capitalValid || reviewChanged : !canClose) return;
    const command: PaperSessionCommand = action === 'run'
      ? { action, password: credential, capitalCeiling: capitalValue, durationHours, reviewedVersion } : { action };
    setCredential('');
    setShowStepUp(false);
    await paper.submit(command);
    await Promise.all([reload(), soak.reload()]);
  }

  function dismissStepUp() {
    setShowStepUp(false);
    setCredential('');
  }

  return <section id="autopilot-session" tabIndex={-1} className="mia-session-hero" aria-labelledby={headingId}>
    <div className="mia-session-main">
      <div className="mia-session-copy">
        <h2 id={headingId}>Trading session</h2>
        <div className="row" role="status"><Badge v={title} tone={emergency ? 'b-bad' : paperUnavailable || paperBlocker ? 'b-warn' : 'b-neutral'} /></div>
        <p id={reasonId}>{details}</p>
        {!identityOnly && environment === 'PAPER' && paper.feedback && <PaperActionStatus feedback={paper.feedback} />}
      </div>
      <div className="mia-session-actions" aria-busy={environment === 'PAPER' && paper.actionBusy}>
        <button type="button" className="primary" disabled={!canRun} aria-describedby={reasonId} onClick={openStepUp}>
          <Icon name="play" size={17} /> Run Session
        </button>
        <button type="button" disabled={!canClose} aria-describedby={reasonId} onClick={() => void changeSession('close')}>Close Session</button>
        {environment === 'PAPER' && paper.feedback?.phase === 'unconfirmed' &&
          <button type="button" className="sm" onClick={() => void paper.checkOutcome()}>Check outcome</button>}
        {identityOnly
          ? <Link to="/settings#settings-guardian" className="mia-panel-link"><Icon name="shield" size={17} /> Guardian status</Link>
          : <Link to="/risk" className="mia-panel-link"><Icon name="shield" size={17} /> Emergency controls</Link>}
      </div>
    </div>
    {identityOnly ? <div className="mia-mandate">
      <dl className="mia-mandate-summary" aria-label="Runtime readiness">
        <div><dt>Owner access</dt><dd>Verified</dd></div>
        <div><dt>Trading account</dt><dd>Unavailable</dd></div>
        <div><dt>Runtime and protection evidence</dt><dd>Unavailable</dd></div>
        <div><dt>FAST and DEEP research data</dt><dd>Unavailable</dd></div>
      </dl>
    </div> : environment === 'PAPER' && (paper.snapshot
      ? <PaperOperationSummary snapshot={paper.snapshot} protectionCurrent={paper.protectionCurrent} />
      : paper.status === 'legacy' && <RuntimeObservations shell={shell} />)}
    {!identityOnly && environment === 'PAPER' && paperState && <MandateSummary paper={paperState} showProtection={paper.status === 'legacy'} />}
    {!identityOnly && environment === 'PAPER' && <details className="mia-session-checklist">
      <summary>PAPER qualification telemetry</summary>
      <PaperSoakSummary telemetry={soak.data} error={soak.error} />
    </details>}
    {!identityOnly && <details className="mia-session-checklist" open={error ? true : undefined}>
      <summary>Session readiness checklist</summary>
      {paperState && <>
        <h3>Binance spot paper checks</h3>
        <ul className="mia-preflight-list" role="list" aria-label="Binance spot paper checks">
          {paperState.checks.map((check) => <li key={check.id}>
            <div className="row between"><strong>{check.label}</strong><Badge v={check.status} /></div>
            <p className="hint">{check.detail}</p>
          </li>)}
        </ul>
      </>}
      {preflight ? <>
      <h3>{mind} research checks</h3>
      <Freshness at={preflight.checkedAt} label="Research checked" />
      <ul className="mia-preflight-list" role="list" aria-label={`${mind} research checks`}>
        {researchChecks?.map((check) => <li key={check.id}>
          <div className="row between"><strong>{check.label}</strong><Badge v={check.status} /></div>
          <p className="hint">{check.detail}</p>
          {check.observedAt && <Freshness at={check.observedAt} label="Observed" />}
        </li>)}
      </ul></> : <p className="hint">{error ?? 'Waiting for server readiness checks.'}</p>}
      <div className="mia-session-links">
        {environment === 'PAPER' && <Link to="/bot#paper-controls">Paper Account</Link>}
        <Link to="/risk">Review Risk Policy</Link>
        <Link to="/connections">Connection Status</Link>
        {environment === 'PAPER' && <Link to="/qa">Live Readiness</Link>}
        <button type="button" className="sm" onClick={() => void Promise.all([reload(), paper.reload(), soak.reload()])}>Refresh checks</button>
      </div>
    </details>}
    {!identityOnly && showStepUp && <Modal title="Authorize Binance spot paper session" onClose={dismissStepUp}>
      <form className="mia-mandate-form" onSubmit={(event) => {
        // Enter in a field never authorizes and never moves focus to the handle (a held key would then repeat on it).
        // Only the swipe control's own explicit paths authorize.
        event.preventDefault();
      }}>
        <p>
          MIA may open Binance spot positions with simulated funds, within the current risk policy and the capital you
          authorize. When the mandate expires, new entries stop and existing positions stay protected until they close.
        </p>
        <label>
          <span className="mia-field-label">Authorized capital (USD)</span>
          <input type="number" inputMode="decimal" max={maxCapital || undefined} step="any" value={capital}
            onChange={(event) => setCapital(event.target.value)} aria-describedby={capitalHint} required autoFocus />
          <span id={capitalHint} className="hint">
            Up to {fmt.usd(maxCapital)} of paper capital. This limit includes positions that are already open.
          </span>
        </label>
        <label>
          <span className="mia-field-label">Mandate duration</span>
          <select value={durationHours} onChange={(event) => setDurationHours(Number(event.target.value))}>
            {DURATIONS.map((option) => <option key={option.hours} value={option.hours}>{option.label}</option>)}
          </select>
        </label>
        <label>
          <span className="mia-field-label">{usesAuthenticator ? 'Authenticator code' : 'Owner passphrase'}</span>
          <input
            type={usesAuthenticator ? 'text' : 'password'}
            inputMode={usesAuthenticator ? 'numeric' : undefined}
            maxLength={usesAuthenticator ? 6 : 1024}
            pattern={usesAuthenticator ? '[0-9]{6}' : undefined}
            autoComplete={usesAuthenticator ? 'one-time-code' : 'current-password'}
            aria-label={usesAuthenticator ? 'Authenticator step-up code' : 'Owner passphrase for step-up authentication'}
            placeholder={usesAuthenticator ? 'Six-digit authenticator code' : 'Owner passphrase (step-up)'}
            value={credential}
            onChange={(event) => setCredential(event.target.value)}
            required
          />
        </label>
        <dl className="mia-auth-preview" aria-label="Permissions you are authorizing">
          <div><dt>Environment</dt><dd>PAPER (simulated funds)</dd></div>
          <div><dt>Market</dt><dd>Binance Spot</dd></div>
          <div><dt>Capital ceiling</dt><dd>{fmt.usd(capitalValid ? capitalValue : null)}</dd></div>
          <div><dt>Session duration</dt><dd>{DURATIONS.find((option) => option.hours === durationHours)?.label}</dd></div>
          <div><dt>Withdrawal permission</dt><dd>Not granted</dd></div>
        </dl>
        {reviewChanged && <p role="status">The PAPER session changed during authorization. Reopen Run Session to review it.</p>}
        <SwipeAuthorize label="Swipe to authorize" busy={paper.actionBusy}
          disabled={!credential || !capitalValid || !canRun || reviewChanged}
          onAuthorize={() => void changeSession('run')} />
        <div className="row">
          <button type="button" onClick={dismissStepUp}>Cancel</button>
        </div>
      </form>
    </Modal>}
  </section>;
}

type Activity = {
  at: number;
  kind: 'DECISION' | 'FILL' | 'REJECTION' | 'ALERT' | 'INCIDENT';
  title: string;
  detail: string;
  tone: 'good' | 'bad' | 'warn' | 'info';
  link: string | null;
  count: number;
  firstAt: number;
};
const categories: Record<Activity['kind'], string> = {
  DECISION: 'Strategy', FILL: 'Execution', REJECTION: 'Risk', ALERT: 'System', INCIDENT: 'Position',
};
const lifecycleTitles: Record<string, string> = {
  OWNER_OPEN_SPOT_PAPER_SESSION: 'Session authorized', OWNER_CLOSE_REQUESTED: 'Owner requested close',
  DRAIN_COMPLETE: 'Session closed after reconciliation', MANDATE_EXPIRED: 'Mandate expired',
  DRAIN_RECOVERY_FENCED: 'New runtime took over close', BOOT_RECOVERY_STARTED: 'Recovery started',
  BOOT_RECOVERY_LOCKED: 'Recovery locked entries', RISK_HALT: 'Risk governor suspended entries',
  EMERGENCY_STOP_TRIGGERED: 'Emergency stop activated',
};

function SessionTimeline({ snapshot }: { snapshot: PaperSessionSnapshot }) {
  if (!snapshot.lifecycle.length) return <Empty>No verified lifecycle transitions are available for this PAPER authorization.</Empty>;
  return <ol className="mia-activity-list" role="list" aria-label="Recorded PAPER session transitions">
    {snapshot.lifecycle.map(event => <li key={event.id}>
      <div className="row between">
        <strong>{lifecycleTitles[event.kind] ?? 'Session state changed'}</strong>
        <span className="hint"><ObservationTime at={event.at} serverTime={snapshot.observedAt} /></span>
      </div>
      <p>{paperSessionLabels[event.fromState] ?? 'Paper session closed'} → {paperSessionLabels[event.toState] ?? 'Paper session closed'}</p>
    </li>)}
  </ol>;
}

export function AutopilotActivity({ paper, environment }: { paper: PaperSessionView; environment: Environment }) {
  const legacy = environment === 'PAPER' && paper.status === 'legacy';
  const { data, error } = useApi<{ activity: Activity[] }>(legacy ? '/api/activity' : null,
    { topics: ['decision', 'order', 'position', 'notification', 'risk', 'scan'], every: 30_000, isolatePath: true, nonOverlapping: true });
  if (!legacy) return <Card title="MIA Activity" className="mia-activity">
    <h3>Session timeline</h3>
    {environment === 'LIVE' ? <Empty>Live execution is locked.</Empty>
      : paper.snapshot ? <SessionTimeline snapshot={paper.snapshot} />
      : <Empty>{paper.status === 'waiting' ? 'Waiting for PAPER session evidence.' : 'PAPER session timeline unavailable.'}</Empty>}
    {environment === 'PAPER' && <Link to="/overview#account-activity">Account-wide activity in Overview</Link>}
  </Card>;
  return <Card title="MIA Activity" className="mia-activity" flush>
    <Empty>Recent account activity across sessions</Empty>
    {error ? <Empty>Activity unavailable. <Link to="/connections">Check connections</Link></Empty>
      : data?.activity.length ? <ul className="mia-activity-list">
        {data.activity.slice(0, 8).map((item) => <li key={JSON.stringify([item.kind, item.at, item.title, item.detail])}>
          <details>
            <summary>
              <span className="row between">
                <Badge v={categories[item.kind]} tone={`b-${item.tone}`} />
                <time className="hint" dateTime={new Date(item.at).toISOString()} title={fmt.time(item.at)}>
                  {new Date(item.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </time>
              </span>
              <strong>{item.title}</strong>
              {item.count > 1 && <span className="hint"> · {item.count} events since {fmt.time(item.firstAt)}</span>}
            </summary>
            <p>{item.detail}</p>
            {item.link && <Link to={item.link}>View recorded evidence <Icon name="arrow-up-right" size={13} /></Link>}
          </details>
        </li>)}
      </ul> : <Empty>{data ? 'No decisions, paper fills or alerts have been recorded yet.' : 'Loading activity…'}</Empty>}
  </Card>;
}
