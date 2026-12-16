import { describe, expect, it } from 'vitest';
import type { ShellDto } from '../../status';
import { mapJoeState, type JoeSignals } from './JoeStateMapper';

const NOW = 1_800_000_000_000;
function shell(over: Partial<ShellDto> = {}): ShellDto {
  return {
    mode: 'PAPER', display: 'PAPER', control: { emergency: false, pausedNewOrders: false },
    bot: { running: true, cycles: 12, lastScanAt: NOW - 30_000, lastTickerAt: NOW - 5_000, lastError: null },
    account: { equity: 10_000, dailyPnlPct: 0, weeklyPnlPct: 0, drawdownPct: 0, openRiskPct: 0, openCount: 0, deposits: 10_000, consecutiveLosses: 0, marksMissing: 0 },
    policyAccepted: true, riskLimits: null,
    dataHealth: { stale: false, tickersAt: NOW - 10_000, scanAt: NOW - 30_000, live: 7, degraded: 0 },
    unread: 0, gates: 'locked', liveAllowed: false, offline: false, scanIntervalMs: 60_000, tickerIntervalMs: 15_000, serverTime: NOW,
    ...over,
  };
}
const base: JoeSignals = { shell: shell(), shellUnavailable: false, streamConnected: true, sessionState: 'CLOSED',
  runtimeCurrent: true, protectionBlocked: false, chat: 'idle' };
const view = (over: Partial<JoeSignals>) => mapJoeState({ ...base, ...over });
const state = (over: Partial<JoeSignals>) => view(over).state;

describe('Trader Joe state mapping', () => {
  it('is on standby when the observed session is closed', () => {
    expect(mapJoeState(base)).toEqual({ state: 'STANDBY', caption: expect.stringContaining('No PAPER session') });
  });
  it('never looks busy when the status is missing, malformed or unreachable', () => {
    for (const over of [{ shell: null }, { shell: { mode: 'PAPER' } }, { shellUnavailable: true }] as Partial<JoeSignals>[]) {
      expect(state({ ...over, sessionState: 'RUNNING' })).toBe('SYSTEM_ERROR');
    }
  });
  it('follows the chat request', () => {
    expect(state({ chat: 'composing' })).toBe('LISTENING');
    expect(state({ chat: 'waiting' })).toBe('TYPING');
  });
  it('shows feed health and observed safety states ahead of chat reactions', () => {
    expect(state({ shell: shell({ control: { emergency: true, pausedNewOrders: true } }), sessionState: 'RUNNING' })).toBe('RISK_ALERT');
    expect(state({ sessionState: 'EMERGENCY_KILL_SWITCH' })).toBe('RISK_ALERT');
    expect(state({ streamConnected: false, sessionState: 'RUNNING' })).toBe('DISCONNECTED');
    expect(state({ shell: shell({ dataHealth: { stale: true, tickersAt: 0, scanAt: 0, live: 0, degraded: 1 } }) })).toBe('DISCONNECTED');
    expect(state({ sessionState: 'CLOSING_DRAINING_ENTRIES', chat: 'waiting' })).toBe('SESSION_CLOSING');
  });
  it('requires a current engine generation before showing the monitoring pose', () => {
    expect(state({ sessionState: 'RUNNING' })).toBe('MONITORING');
    expect(view({ sessionState: 'RUNNING', runtimeCurrent: false })).toEqual({
      state: 'SYSTEM_ERROR', caption: expect.stringContaining('Current engine activity is unverified'),
    });
    expect(state({ sessionState: 'ENTRY_SUSPENDED_RISK_HALT' })).toBe('RISK_ALERT');
  });
  it('keeps protective alerts above chat and disconnected data', () => {
    const emergency = shell({ control: { emergency: true, pausedNewOrders: true } });
    for (const chat of ['composing', 'waiting'] as const) {
      expect(state({ shell: emergency, chat })).toBe('RISK_ALERT');
      expect(state({ streamConnected: false, chat })).toBe('DISCONNECTED');
      expect(state({ protectionBlocked: true, streamConnected: false, chat })).toBe('RISK_ALERT');
    }
  });
  it('describes emergency and closing from the observed lifecycle', () => {
    expect(view({ sessionState: 'EMERGENCY_KILL_SWITCH' }).caption).toBe('Emergency stop is active. New entries are blocked.');
    expect(view({ sessionState: 'CLOSING_DRAINING_ENTRIES' }).caption).toBe('The PAPER session is closing. New entries are blocked.');
  });
  it('never claims there is no session when the session state is unknown or recovering', () => {
    expect(view({ sessionState: null })).toEqual({ state: 'SYSTEM_ERROR', caption: expect.stringContaining('could not be verified') });
    expect(state({ sessionState: 'RECOVERING_ON_BOOT' })).toBe('RECOVERING');
  });
});
