import { setupOwner } from '../server/src/api/auth.js';
import { _test as engine, attachBoundedRuntime, drainBot } from '../server/src/bot/bot.js';
import { config } from '../server/src/config.js';
import { updateControl } from '../server/src/core/mode.js';
import { closeDb } from '../server/src/db/db.js';
import { recordOpportunity } from '../server/src/ditas/memory.js';
import { linkClosedTrades } from '../server/src/ditas/tradeOutcomes.js';
import { buildApp } from '../server/src/index.js';
import { market } from '../server/src/market/store.js';
import { currentLease } from '../server/src/ops/lease.js';
import { ledger, PAPER_ACCOUNT } from '../server/src/portfolio/ledger.js';
import { acceptPolicy, DEFAULT_POLICY } from '../server/src/risk/policy.js';
import { report as syntheticDecision, seedMarket } from '../server/test/crash/harness.js';
import { submitFixtureEntry } from '../server/test/entryFixtures.js';
import { promoteStrategiesWithEvidence, setBook } from '../server/test/helpers.js';

if (!process.send || !config.offline || !process.env.MIA_DATA_DIR) throw new Error('Expected an isolated PAPER browser fixture');
globalThis.fetch = async () => { throw new Error('External requests are disabled in the PAPER browser fixture'); };
const app = await buildApp();
setupOwner('isolated paper browser owner');
acceptPolicy('owner', DEFAULT_POLICY);
promoteStrategiesWithEvidence();
updateControl('owner', { mode: 'PAPER' });
ledger(PAPER_ACCOUNT, 'DEPOSIT', 10_000);
const asset = seedMarket();

function sampleBook(mid: number, sequence: number) {
  setBook(asset.inst.id, mid);
  market.deep.get(asset.inst.id)!.book!.lastUpdateId = sequence;
}

// The fixture uses the ordinary admission path. It supplies the market input
// locally and invokes the real protection lane without starting provider polling.
sampleBook(asset.last, 1);
config.offline = false;
attachBoundedRuntime();
if (!engine.holdEngine() || (await engine.protectionLane()).status !== 'COMPLETED') throw new Error('PAPER fixture could not establish protection');

await app.listen({ host: '127.0.0.1', port: 0 });
const bound = app.server.address();
if (!bound || typeof bound === 'string') throw new Error('PAPER fixture did not bind a loopback port');
process.send({ port: bound.port });

process.on('message', async (command) => {
  try {
    const fence = currentLease('engine');
    if (!fence) throw new Error('PAPER fixture lost the engine lease');
    if (command === 'enter') {
      sampleBook(asset.last, 2);
      const decision = syntheticDecision(asset.inst.id, asset.last, 'PAPER_TRADE');
      const entry = submitFixtureEntry(decision, 'bot', undefined, fence);
      if (!entry.ok) throw new Error(`PAPER fixture entry refused: ${entry.reason}`);
      recordOpportunity({ kind: 'DECISION', instrumentId: asset.inst.id, strategyId: decision.strategy.id,
        dedupeKey: `decision:${decision.id}`, reason: 'Synthetic browser fixture', report: decision });
      process.send!({ positionId: entry.positionId });
    } else if (command === 'protect') {
      sampleBook(asset.last * 0.95, 3);
      const result = await engine.protectionLane();
      if (result.status !== 'COMPLETED') throw new Error(`PAPER fixture protection failed: ${result.reason}`);
      linkClosedTrades(Date.now(), { fence });
      process.send!({ protected: true });
    }
  } catch (error) {
    process.send!({ error: error instanceof Error ? error.message : String(error) });
  }
});

process.once('SIGTERM', async () => {
  await drainBot();
  await app.close();
  closeDb();
  process.disconnect();
});
