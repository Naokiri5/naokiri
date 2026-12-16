// Run from the project root: node --import tsx scripts/benchmark-mia.mjs [workload]
// Offline, deterministic synthetic fixtures. No live providers, orders or production data.
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

process.env.MIA_OFFLINE = '1';
process.env.MIA_AUTH_MODE = 'passphrase';
delete process.env.MIA_DATA_DIR;
const load = file => import(pathToFileURL(resolve(file)).href);
const server = file => load('server/src/' + file + '.ts');
const stable = (_, v) => {
  if (typeof v === 'bigint') return String(v) + 'n';
  if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
  return Object.is(v, -0) ? '-0' : v;
};
const start = 1_700_000_000_000;
const checks = {};
function measure(name, runs, task) {
  const hash = createHash('sha256');
  const samples = [];
  for (let i = -2; i < runs; i++) {
    const t = performance.now();
    const result = task(i);
    const ms = performance.now() - t;
    if (i < 0) continue;
    samples.push(ms);
    hash.update(JSON.stringify(result, stable) + '\n');
  }
  checks[name] = hash.digest('hex');
  samples.sort((a, b) => a - b);
  const pick = p => +samples[Math.ceil(p * runs) - 1].toFixed(5);
  console.log(JSON.stringify({ name, runs, p50_ms: pick(.5), p95_ms: pick(.95), sha256: checks[name] }));
}

const workloads = {
  async features() {
    const { FeatureEngine } = await server('features/indicators');
    const { synthCandles } = await load('server/test/helpers.ts');
    const candles = synthCandles(1200, { seed: 85 });
    measure('closed candles ×1200', 36, () => {
      const engine = new FeatureEngine({ chartObservations: true });
      for (const candle of candles) engine.ingest([candle], candle.closeTime + 1);
      assert.equal(engine.last.t, candles.at(-1).t);
      return [engine.history, engine.chartEmaObservations(), engine.chartAtrSlope('1h', candles.at(-1).closeTime + 1)];
    });
  },
  async strategy() {
    const { backtest } = await server('lab/backtest');
    const { STRATEGIES } = await server('lab/strategies');
    const { synthCandles } = await load('server/test/helpers.ts');
    const { INTERVAL_MS } = await server('market/types');
    const strategy = STRATEGIES[0];
    const candles = synthCandles(2400, { seed: 45, step: INTERVAL_MS[strategy.interval] });
    measure('single strategy ×2400 bars', 20, () => backtest(strategy, 'synthetic', candles));
  },
  async bars() {
    const { FAST_TRADE_BARS, TradeBarBuilder } = await server('market/tradeBars');
    const instrumentId = 'SOLANA_JUPITER:TEST';
    const events = Array.from({ length: 5000 }, (_, i) => ({
      instrumentId, eventId: 'trade' + i, eventTimeMs: start + i * 10, priceFp: 1_000_000_000n + BigInt(i),
      baseQtyFp: 1_000_000_000n, aggressor: i % 2 ? 'sell' : 'buy', participant: 'p' + (i % 40), finality: 'final',
    }));
    measure('FAST ×5000 events', 24, () => {
      const builder = new TradeBarBuilder({ ...FAST_TRADE_BARS, instrumentId });
      for (const e of events) builder.ingest(e, e.eventTimeMs);
      builder.advance(start + 52_000);
      assert.equal(builder.quality().accepted, events.length);
      return [builder.digest(), builder.quality()];
    });
  },
  async discovery() {
    const { market } = await server('market/store');
    const { discover } = await server('market/discover');
    const { seedInstrument } = await load('server/test/helpers.ts');
    market.reset();
    const { inst } = seedInstrument('B0USDT', { nowTs: start });
    const ticker = market.tickers.get(inst.id);
    for (let i = 1; i < 750; i++) {
      const base = 'B' + i, symbol = base + 'USDT', instrumentId = 'crypto:binance:' + symbol;
      market.tickers.set(instrumentId, { ...ticker, instrumentId, symbol, base,
        quoteVolume: (1 + (i * 73) % 65) * 1e6, changePct: (i * 97) % 33 - 16 });
      if (i < 50) market.deep.set(instrumentId, { ...market.deep.get(inst.id), instrument: { ...inst, id: instrumentId, symbol, base } });
    }
    measure('discovery ×750 tickers', 200, () => {
      const result = discover();
      assert.equal(result.universe, 750);
      return result;
    });
    market.reset();
  },
  async research() {
    const { performanceMetrics } = await server('knowledge/research');
    const trades = Array.from({ length: 250 }, (_, i) => ({ r: ((i * 17) % 57 - 20) / 19, bars: i % 7 }));
    measure('bootstrap ×250 trades ×1000 draws', 40, i => performanceMetrics(trades, 0.5, 8000, '1h', i + 31));
  },
  async evidence() {
    const { openDb, closeDb } = await server('db/db');
    const { releaseGates, TEST_GATE_REQUIREMENTS } = await server('qa/gates');
    const files = new Map();
    for (const { file, fullName } of TEST_GATE_REQUIREMENTS.G01) {
      if (!files.has(file)) files.set(file, new Set());
      files.get(file).add(fullName);
    }
    const testResults = Array.from(files, ([file, names]) => ({ name: resolve(file), status: 'passed',
      assertionResults: [...names].map(fullName => ({ fullName, status: 'passed' })) }));
    const total = 2600;
    for (let i = testResults.reduce((n, s) => n + s.assertionResults.length, 0); i < total; i++) {
      testResults[i % testResults.length].assertionResults.push({ fullName: 'synthetic case ' + i, status: 'passed' });
    }
    const report = { success: true, startTime: start, testResults, numTotalTests: total, numPassedTests: total,
      numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, numTotalTestSuites: files.size, numPassedTestSuites: files.size,
      numPendingTestSuites: 0, numFailedTestSuites: 0 };
    openDb(':memory:');
    try {
      measure('gate review ×2600 assertions', 25, () => {
        const result = releaseGates(report);
        assert.equal(result.liveAllowed, false);
        assert.equal(result.gates.find(g => g.id === 'G09').status, 'PASS');
        return result;
      });
    } finally { closeDb(); }
  },
  async format() {
    const { fmt } = await load('web/src/api.ts');
    const values = Array.from({ length: 300 }, (_, i) => (i % 3 ? i / 7 : 1000 + i / 7));
    measure('market formatting ×300 rows', 45, () => values.map(v => [fmt.usd(v * 100), fmt.px(v)]));
  },
};
const selected = process.argv[2];
if (selected && !Object.hasOwn(workloads, selected)) throw new Error('Choose ' + Object.keys(workloads).join(', '));
for (const [name, run] of Object.entries(workloads)) if (!selected || selected === name) await run();
if (process.env.BENCH_RESULT) writeFileSync(process.env.BENCH_RESULT, JSON.stringify(checks));
