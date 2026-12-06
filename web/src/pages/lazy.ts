/**
 * Route-level code splitting (Project REFINEMENT PH-03). Each page module becomes its own chunk that is downloaded
 * the first time one of its routes renders, instead of every page shipping in the app shell. Pages exported by the
 * same module share one chunk. Behaviour and props are unchanged; `pages/index.ts` remains the eager barrel.
 */
import { lazy, type ComponentType } from 'react';

type Module = Record<string, unknown>;
function page<M extends Module, K extends keyof M & string>(load: () => Promise<M>, name: K) {
  return lazy(async () => ({ default: (await load())[name] as unknown as ComponentType<object> })) as unknown as M[K];
}

const overview = () => import('./Overview');
const markets = () => import('./Markets');
const intel = () => import('./Intel');
const trading = () => import('./Trading');
const account = () => import('./Account');
const joe = () => import('./Joe');
const phase1 = () => import('./Phase1');
const ditas = () => import('./Ditas');
const academy = () => import('./Academy');

export const Overview = page(overview, 'Overview');
export const Terminal = page(markets, 'Terminal');
export const Bubbles = page(markets, 'Bubbles');
export const Whales = page(markets, 'Whales');
export const Holders = page(markets, 'Holders');
export const News = page(markets, 'News');
export const Scanner = page(intel, 'Scanner');
export const Intelligence = page(intel, 'Intelligence');
export const DecisionPage = page(intel, 'DecisionPage');
export const Bot = page(trading, 'Bot');
export const Risk = page(trading, 'Risk');
export const Portfolio = page(trading, 'Portfolio');
export const Journal = page(trading, 'Journal');
export const Calendar = page(trading, 'Calendar');
export const Lab = page(trading, 'Lab');
export const Wallet = page(account, 'Wallet');
export const Connections = page(account, 'Connections');
export const Notifications = page(account, 'Notifications');
export const QA = page(account, 'QA');
export const Settings = page(account, 'Settings');
export const JoePage = page(joe, 'JoePage');
export const JoeDrawer = page(joe, 'JoeDrawer');
export const Discover = page(phase1, 'Discover');
export const Qhef = page(phase1, 'Qhef');
export const SecurityCenter = page(phase1, 'SecurityCenter');
export const CopyTrading = page(phase1, 'CopyTrading');
export const History = page(phase1, 'History');
export const Ditas = page(ditas, 'Ditas');
export const Academy = page(academy, 'Academy');
