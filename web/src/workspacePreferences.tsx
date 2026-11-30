import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

export const WORKSPACE_PREF_KEY = 'mia:workspace-display:v1';
export const EQUITY_RANGES = ['24H', '7D', '30D', 'ALL'] as const;
export const RESEARCH_TIMEFRAMES = ['15m', '1h', '4h'] as const;
export type EquityRange = typeof EQUITY_RANGES[number];
export type ResearchTimeframe = typeof RESEARCH_TIMEFRAMES[number];
export type DisplayPreferences = { equityRange: EquityRange; researchTimeframe: ResearchTimeframe; reduceMotion: boolean; sidebarCollapsed: boolean };
const defaults: DisplayPreferences = { equityRange: 'ALL', researchTimeframe: '1h', reduceMotion: false, sidebarCollapsed: false };

/** Allowlist presentation values; never retain account, authentication or execution state. */
export function parseDisplayPreferences(raw: string | null): DisplayPreferences {
  try {
    const v = JSON.parse(raw ?? 'null');
    if (!v || typeof v !== 'object') return { ...defaults };
    return {
      equityRange: EQUITY_RANGES.includes(v.equityRange) ? v.equityRange : defaults.equityRange,
      researchTimeframe: RESEARCH_TIMEFRAMES.includes(v.researchTimeframe) ? v.researchTimeframe : defaults.researchTimeframe,
      reduceMotion: v.reduceMotion === true,
      sidebarCollapsed: v.sidebarCollapsed === true,
    };
  } catch { return { ...defaults }; }
}

export function filterEquityCurve<T extends { t: number; equity: number }>(points: readonly T[], range: EquityRange, now: number): T[] {
  const days = { '24H': 1, '7D': 7, '30D': 30, ALL: Infinity }[range];
  return points.filter(p => Number.isFinite(p.t) && Number.isFinite(p.equity) && p.t <= now && p.t >= now - days * 86_400_000);
}

type WorkspaceContext = {
  preferences: DisplayPreferences;
  update: <K extends keyof DisplayPreferences>(key: K, value: DisplayPreferences[K]) => void;
  reducedMotion: boolean;
  deviceReducedMotion: boolean;
  persisted: boolean;
};
const Context = createContext<WorkspaceContext | null>(null);
const query = '(prefers-reduced-motion: reduce)';

export function WorkspacePreferencesProvider({ children }: { children: ReactNode }) {
  const [preferences, setPreferences] = useState(() => {
    try { return parseDisplayPreferences(localStorage.getItem(WORKSPACE_PREF_KEY)); }
    catch { return { ...defaults }; }
  });
  const [deviceReducedMotion, setDeviceReducedMotion] = useState(() => typeof matchMedia === 'function' && matchMedia(query).matches);
  const [persisted, setPersisted] = useState(false);
  const reducedMotion = preferences.reduceMotion || deviceReducedMotion;
  useEffect(() => {
    try { localStorage.setItem(WORKSPACE_PREF_KEY, JSON.stringify(preferences)); setPersisted(true); }
    catch { setPersisted(false); }
  }, [preferences]);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const media = matchMedia(query);
    const sync = () => setDeviceReducedMotion(media.matches);
    sync(); media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.miaReducedMotion = String(reducedMotion);
    return () => { delete document.documentElement.dataset.miaReducedMotion; };
  }, [reducedMotion]);
  const update: WorkspaceContext['update'] = (key, value) => setPreferences(old => ({ ...old, [key]: value }));
  return <Context.Provider value={{ preferences, update, reducedMotion, deviceReducedMotion, persisted }}>{children}</Context.Provider>;
}

export function useWorkspacePreferences() {
  const value = useContext(Context);
  if (!value) throw new Error('WorkspacePreferencesProvider is missing');
  return value;
}
