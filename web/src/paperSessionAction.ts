import type { PaperSessionSnapshot } from './paperSessionSnapshot';

export type PaperSessionAction = 'run' | 'close';
export type PaperSessionCommand = { action: 'close' } | {
  action: 'run'; password: string; capitalCeiling: number; durationHours: number; reviewedVersion: number | null | undefined;
};

export function paperActionAcknowledged(action: PaperSessionAction, response: unknown): boolean {
  if (!response || typeof response !== 'object' || !('state' in response)) return false;
  return action === 'run' ? response.state === 'RUNNING' : isCloseState(response.state);
}

function isCloseState(state: unknown): boolean {
  return state === 'CLOSING_DRAINING_ENTRIES' || state === 'CLOSED' || state === 'EMERGENCY_KILL_SWITCH';
}

function samePaperActionBaseline(before: PaperSessionSnapshot | null, after: PaperSessionSnapshot | null): boolean {
  if (!before || !after || after.observedAt < before.observedAt) return false;
  const old = before.session;
  const current = after.session;
  return old === null ? current === null : current?.id === old.id && current.version === old.version &&
    current.fenceEpoch === old.fenceEpoch && current.openedVersion === old.openedVersion && current.state === old.state;
}

/** A fresh canonical review can qualify another deliberate action without resolving the earlier request. */
export function canReviewPaperAction(before: PaperSessionSnapshot | null, after: PaperSessionSnapshot | null): boolean {
  if (!before || !after || after.observedAt < before.observedAt || after.entry.status === 'UNAVAILABLE') return false;
  const old = before.session;
  const current = after.session;
  if (current && current.state !== 'CLOSED' && (current.openedVersion === null || !after.lifecycle.length)) return false;
  if (samePaperActionBaseline(before, after)) return true;
  return !!old && !!current && current.id === old.id && current.version > old.version &&
    current.fenceEpoch === old.fenceEpoch && current.openedVersion !== null && current.openedVersion === old.openedVersion && after.lifecycle.length > 0;
}

/** A later durable state is evidence about the session. The endpoint has no command correlation ID. */
export function observePaperAction(action: PaperSessionAction, before: PaperSessionSnapshot | null,
  after: PaperSessionSnapshot | null, accepted: boolean): 'state-observed' | 'authorization-changed' | null {
  const current = after?.session;
  if (!before || !after || !current || after.observedAt < before.observedAt ||
    current.openedVersion === null || !after.lifecycle.length) return null;
  const previous = before.session;
  if (accepted && action === 'close' && isCloseState(current.state) &&
    samePaperActionBaseline(before, after)) return 'state-observed';
  if (current.version <= (previous?.version ?? 0) || (previous && previous.id !== current.id)) return null;

  if (action === 'run') {
    if (current.openedVersion <= (previous?.version ?? 0) ||
      !after.lifecycle.some(event => event.version === current.openedVersion && event.kind === 'OWNER_OPEN_SPOT_PAPER_SESSION')) return null;
    return 'state-observed';
  }

  if (!previous || previous.openedVersion === null) return null;
  if (previous.openedVersion !== current.openedVersion) return 'authorization-changed';
  return isCloseState(current.state) ? 'state-observed' : null;
}
