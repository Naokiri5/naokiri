import { useApi, fmt } from './api';

/** The server marks a snapshot stale after this age; the client re-checks so a cached response cannot hide it. */
export const RESEARCH_STALE_AFTER_MS = 45 * 60_000;

type LaneView = { status: 'OBSERVED' } | { status: 'UNAVAILABLE'; reason: string };
export interface ResearchView { capturedAt: number; ageMs: number; stale: boolean; fast: LaneView; deep: LaneView }

function lane(value: any): LaneView | null {
  if (value?.status === 'OBSERVED') return { status: 'OBSERVED' };
  return value?.status === 'UNAVAILABLE' && typeof value.reason === 'string' ? { status: 'UNAVAILABLE', reason: value.reason } : null;
}

/** Anything that is not the exact research-only shape is treated as unavailable. */
export function parseResearchLatest(raw: any): ResearchView | null {
  const snapshot = raw?.snapshot;
  if (raw?.schemaVersion !== 'mia.research-latest.v1' || snapshot?.schemaVersion !== 'mia.research-snapshot.v1' ||
      snapshot.rolloutMode !== 'RESEARCH_ONLY' || snapshot.tradingAuthority !== false) return null;
  const capturedAt = Date.parse(snapshot.capturedAt);
  const fast = lane(snapshot.fast), deep = lane(snapshot.deep);
  if (!Number.isFinite(capturedAt) || !Number.isFinite(raw.ageMs) || raw.ageMs < 0 || !fast || !deep) return null;
  return { capturedAt, ageMs: raw.ageMs, stale: raw.stale === true || raw.ageMs > RESEARCH_STALE_AFTER_MS, fast, deep };
}

/** Latest research-only snapshot for the signed-in owner; null while loading, unavailable or invalid. */
export function useResearchLatest(enabled: boolean): ResearchView | null {
  const { data, error } = useApi<unknown>(enabled ? '/api/research/latest' : null, { every: 60_000 });
  return enabled && !error ? parseResearchLatest(data) : null;
}

export const researchTime = (view: ResearchView) => fmt.time(view.capturedAt);
