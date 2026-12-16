import { Link } from 'react-router-dom';
import { researchTime, type ResearchView } from '../research';
import { Card } from '../ui';

/**
 * Shown in the identity-only workspace, where sign-in works but this deployment has no BrainOS engine behind it
 * (the static site answers every runtime request with the fail-closed runtime gate). It says why the session tiles
 * below read "Unavailable" and what the owner can do. The only data it reads is the scheduled research-only snapshot;
 * it offers no trading action.
 */
export function EngineConnection({ research }: { research: ResearchView | null }) {
  if (research) return <Card className="mia-engine-connection" title="BrainOS research mode">
    <p className="mia-engine-lede">BrainOS research last updated <time dateTime={new Date(research.capturedAt).toISOString()}>{researchTime(research)}</time>.
      {research.stale ? ' This snapshot is stale: the scheduled research pass has not completed recently.' : ''} This is research only: the MIA engine is not
      connected, so paper and live execution stay locked.</p>
    <p className="hint">Research evidence never authorizes an order. Guardian evidence is in <Link to="/settings#settings-guardian">Settings, Guardian</Link>.</p>
  </Card>;
  return <Card className="mia-engine-connection" title="BrainOS engine not connected">
    <p className="mia-engine-lede">You are signed in, but this site is not connected to the MIA engine, the always-on server where
      BrainOS runs. Until it is, market data, FAST and DEEP research, paper sessions and Trader Joe answers stay unavailable,
      and paper and live execution stay locked.</p>
    <p className="hint">Owner next step: approve an engine host for this domain under the hosting policy, then run the paper soak
      check before cutover. Current evidence is in <Link to="/settings#settings-guardian">Settings, Guardian</Link>.</p>
  </Card>;
}
