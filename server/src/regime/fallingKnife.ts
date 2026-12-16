/**
 * Falling-knife state machine over closed candles.
 *
 * A sharp drop is not a buying opportunity by itself. This replays the closed bars after a downward shock
 * (regime/shock.ts) and separates continued collapse from stabilization and a reversal that holds:
 *
 *   NORMAL -> SHOCK_DETECTED          a closed bar is a downward shock
 *   SHOCK_DETECTED / COLLAPSE_CONTINUING / INVALIDATED
 *     -> COLLAPSE_CONTINUING          a later bar makes a lower low
 *     -> STABILIZATION_CANDIDATE      a later bar holds above the running low
 *   STABILIZATION_CANDIDATE
 *     -> REVERSAL_CANDIDATE           a close reclaims the midpoint of the drop
 *   REVERSAL_CANDIDATE
 *     -> RECOVERY_CONFIRMED           a later close clears the reversal bar's high (follow-through)
 *     -> INVALIDATED                  a lower low breaks the reversal hypothesis
 *   any active state -> NORMAL        KNIFE_EXPIRY_BARS pass without a lower low or a further down shock
 *
 * The result is replayed from the supplied window only (at most KNIFE_REPLAY_BARS bars after the shock baseline, so a
 * shock older than the window is not seen); the same window always gives the same state.
 * It is research evidence with no order authority. Its entry restriction is advisory: it may only ever make the
 * system more cautious, and nothing here can authorize an entry.
 */
import type { Candle } from '../market/types.js';
import { assessMarketShock, SHOCK_BASELINE_BARS } from './shock.js';

export const FALLING_KNIFE_POLICY_VERSION = 'falling-knife-v1';
/** Bars replayed through the state machine (the shock detector needs its own baseline before each). */
export const KNIFE_REPLAY_BARS = 48;
/** Bars without a new low after which an episode ends. */
export const KNIFE_EXPIRY_BARS = 24;

export type FallingKnifeState = 'NORMAL' | 'SHOCK_DETECTED' | 'COLLAPSE_CONTINUING' | 'STABILIZATION_CANDIDATE'
  | 'REVERSAL_CANDIDATE' | 'RECOVERY_CONFIRMED' | 'INVALIDATED';

export type KnifeEntryRestriction = 'NONE' | 'NO_NEW_LONGS' | 'REVERSAL_RESEARCH_ONLY';

export interface FallingKnifeTransition { at: number; from: FallingKnifeState; to: FallingKnifeState }

export interface FallingKnifeAssessment {
  policyVersion: typeof FALLING_KNIFE_POLICY_VERSION;
  /** Open time of the latest closed bar replayed. */
  asOfBar: number;
  state: FallingKnifeState;
  /** Open time of the shock bar that started the current episode, or null in NORMAL. */
  shockAt: number | null;
  barsSinceShock: number | null;
  /** Close before the shock, lowest low since, and their midpoint. Null in NORMAL. */
  anchors: { origin: number; low: number; midpoint: number } | null;
  entryRestriction: KnifeEntryRestriction;
  transitions: FallingKnifeTransition[];
  tradingAuthority: false;
}

const RESTRICTION: Record<FallingKnifeState, KnifeEntryRestriction> = {
  NORMAL: 'NONE', RECOVERY_CONFIRMED: 'NONE', REVERSAL_CANDIDATE: 'REVERSAL_RESEARCH_ONLY',
  SHOCK_DETECTED: 'NO_NEW_LONGS', COLLAPSE_CONTINUING: 'NO_NEW_LONGS', STABILIZATION_CANDIDATE: 'NO_NEW_LONGS',
  INVALIDATED: 'NO_NEW_LONGS',
};

interface Episode { shockAt: number; shockIndex: number; origin: number; low: number; lowIndex: number; reversalHigh: number | null }

/**
 * Replay the last KNIFE_REPLAY_BARS closed bars of one instrument's contiguous, validated series.
 * Returns null when the latest bar cannot be assessed (insufficient history or invalid prices).
 */
export function assessFallingKnife(candles: readonly Candle[]): FallingKnifeAssessment | null {
  if (!Array.isArray(candles) || candles.length < SHOCK_BASELINE_BARS + 2) return null;
  const latestShock = assessMarketShock(candles);
  if (!latestShock) return null;
  const first = Math.max(SHOCK_BASELINE_BARS + 1, candles.length - KNIFE_REPLAY_BARS);
  let state = 'NORMAL' as FallingKnifeState;
  let episode = null as Episode | null;
  const transitions: FallingKnifeTransition[] = [];
  const move = (to: FallingKnifeState, at: number) => {
    if (to !== state) transitions.push({ at, from: state, to });
    state = to;
  };

  for (let i = first; i < candles.length; i++) {
    const bar = candles[i];
    const shock = i === candles.length - 1 ? latestShock : assessMarketShock(candles.slice(0, i + 1));
    if (shock?.shock && shock.direction === 'DOWN') {
      // A further shock keeps the pre-collapse origin of an active episode.
      const origin = episode ? episode.origin : candles[i - 1].c;
      const lowIndex = episode && episode.low <= bar.l ? episode.lowIndex : i;
      episode = { shockAt: bar.t, shockIndex: i, origin, low: Math.min(bar.l, episode?.low ?? bar.l), lowIndex, reversalHigh: null };
      move('SHOCK_DETECTED', bar.t);
      continue;
    }
    if (!episode) continue;
    if (bar.l < episode.low) {
      episode.low = bar.l;
      episode.lowIndex = i;
      episode.reversalHigh = null;
      move(state === 'REVERSAL_CANDIDATE' ? 'INVALIDATED' : 'COLLAPSE_CONTINUING', bar.t);
      continue;
    }
    // Expiry counts from the later of the low and the latest shock, so a fresh shock always restarts the clock.
    if (i - Math.max(episode.lowIndex, episode.shockIndex) >= KNIFE_EXPIRY_BARS) {
      episode = null;
      move('NORMAL', bar.t);
      continue;
    }
    const midpoint = (episode.origin + episode.low) / 2;
    if (state === 'SHOCK_DETECTED' || state === 'COLLAPSE_CONTINUING' || state === 'INVALIDATED') {
      move('STABILIZATION_CANDIDATE', bar.t);
    } else if (state === 'STABILIZATION_CANDIDATE' && bar.c > midpoint) {
      episode.reversalHigh = bar.h;
      move('REVERSAL_CANDIDATE', bar.t);
    } else if (state === 'REVERSAL_CANDIDATE' && episode.reversalHigh !== null && bar.c > episode.reversalHigh) {
      move('RECOVERY_CONFIRMED', bar.t);
    }
  }

  const latest = candles[candles.length - 1];
  return {
    policyVersion: FALLING_KNIFE_POLICY_VERSION, asOfBar: latest.t, state,
    shockAt: episode?.shockAt ?? null,
    barsSinceShock: episode ? candles.length - 1 - episode.shockIndex : null,
    anchors: episode ? { origin: episode.origin, low: episode.low, midpoint: (episode.origin + episode.low) / 2 } : null,
    entryRestriction: RESTRICTION[state], transitions: transitions.slice(-8), tradingAuthority: false,
  };
}
