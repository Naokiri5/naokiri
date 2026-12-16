import type { PaperLifecycleState } from '../../paperSessionSnapshot';
import { isShellDto, type ShellDto } from '../../status';

export type JoeState =
  | 'STANDBY' | 'LISTENING' | 'TYPING' | 'SCANNING' | 'RESEARCHING' | 'MONITORING'
  | 'RISK_ALERT' | 'REJECTION' | 'DISCONNECTED' | 'POSITION_REVIEW' | 'RECOVERING' | 'SESSION_CLOSING' | 'SYSTEM_ERROR';

export interface JoeSignals {
  /** Last /api/shell response (validated here) and whether the shell poll failed or is stale. */
  shell: unknown;
  shellUnavailable: boolean;
  streamConnected: boolean;
  /** Lifecycle and protection come from a fresh canonical PAPER observation. */
  sessionState: PaperLifecycleState | null;
  runtimeCurrent: boolean;
  protectionBlocked: boolean;
  chat: 'idle' | 'composing' | 'waiting';
}

export interface JoeView { state: JoeState; caption: string }

/** Stream payloads lack the source time and current session/generation together, so they do not drive poses. */
export function mapJoeState(s: JoeSignals): JoeView {
  const shell: ShellDto | null = !s.shellUnavailable && isShellDto(s.shell) ? s.shell : null;
  if (shell?.control.emergency || s.sessionState === 'EMERGENCY_KILL_SWITCH') {
    return { state: 'RISK_ALERT', caption: 'Emergency stop is active. New entries are blocked.' };
  }
  if (s.protectionBlocked) return { state: 'RISK_ALERT', caption: 'Position protection needs attention. Review the Risk Center.' };
  if (s.sessionState === 'ENTRY_SUSPENDED_RISK_HALT') return { state: 'RISK_ALERT', caption: 'PAPER entries are suspended by a risk halt.' };
  if (s.sessionState === 'CLOSING_DRAINING_ENTRIES') return { state: 'SESSION_CLOSING', caption: 'The PAPER session is closing. New entries are blocked.' };
  if (s.sessionState === 'RECOVERING_ON_BOOT') return { state: 'RECOVERING', caption: 'The PAPER session is recovering after a restart.' };

  if (!shell) return { state: 'SYSTEM_ERROR', caption: 'MIA status is unavailable. Joe waits until the server reports in again.' };
  if (!s.streamConnected || shell.dataHealth.stale) {
    return { state: 'DISCONNECTED', caption: 'Market data is stale or the data feed is disconnected.' };
  }

  if (s.chat === 'waiting') return { state: 'TYPING', caption: 'Joe is preparing a reply.' };
  if (s.chat === 'composing') return { state: 'LISTENING', caption: 'Listening to your question.' };
  if (s.sessionState === 'RUNNING') return s.runtimeCurrent
    ? { state: 'MONITORING', caption: 'The PAPER session is running.' }
    : { state: 'SYSTEM_ERROR', caption: 'The PAPER session is recorded as running. Current engine activity is unverified.' };
  if (s.sessionState === 'CLOSED') return { state: 'STANDBY', caption: 'No PAPER session is running. Joe is on standby.' };
  return { state: 'SYSTEM_ERROR', caption: 'The PAPER session state could not be verified.' };
}
