import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { all, closeDb, run } from '../src/db/db.js';
import { buildApp } from '../src/index.js';
import { compareStrategies, experimentDetail, storeCandles } from '../src/knowledge/research.js';
import * as lab from '../src/lab/lab.js';
import { STRATEGIES } from '../src/lab/strategies.js';
import { freshDb, synthCandles } from './helpers.js';

const endpoint = '/api/academy/strategy-comparison';
const experiments = '/api/academy/experiments';
const symbol = 'TESTUSDT';
const bars = 1_500;
const history = synthCandles(bars + 1, { t0: Date.UTC(2025, 0, 1), drift: 0.0007 });
const cutoff = history[bars].t + 1;
type Comparison = Awaited<ReturnType<typeof compareStrategies>>;
type Experiment = NonNullable<ReturnType<typeof experimentDetail>>;

describe('Academy strategy comparison', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie: string;
  const offline = config.offline;
  const candidates = STRATEGIES.filter(strategy => strategy.interval === '1h');
  const headers = () => ({ cookie, 'x-mia-csrf': '1' });
  const payload = { symbol, interval: '1h', bars };

  beforeEach(async () => {
    vi.spyOn(Date, 'now').mockReturnValue(cutoff);
    config.offline = true;
    freshDb(false);
    app = await buildApp();
    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: 'academy comparison test owner' } });
    expect(setup.statusCode, setup.body).toBe(200);
    cookie = String(setup.headers['set-cookie']).split(';')[0];
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    config.offline = offline;
    await app?.close();
    closeDb();
  });

  it('uses one closed snapshot, saves a browsable report and leaves trading state intact', async () => {
    const forming = history[bars];
    storeCandles(symbol, '1h', [forming]);
    const fetch = vi.spyOn(lab, 'fetchHistory').mockImplementation(async () => {
      vi.mocked(Date.now).mockReturnValue(forming.closeTime! + 1);
      return history.slice(0, bars);
    });
    config.offline = false;
    const strategyStatus = all('SELECT id, status FROM strategies ORDER BY id');

    const response = await app.inject({ method: 'POST', url: endpoint, headers: headers(), payload });
    expect(response.statusCode, response.body).toBe(200);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(symbol, '1h', bars, cutoff);
    const comparison = response.json<Comparison>();
    expect(comparison.rows.map(row => row.strategyId)).toEqual(candidates.map(strategy => strategy.id));

    const detail = await app.inject({ url: `${experiments}/${comparison.comparisonId}`, headers: { cookie } });
    expect(detail.statusCode, detail.body).toBe(200);
    const report = detail.json<Experiment>();
    expect(report).toMatchObject({ kind: 'strategy_comparison', verdict: 'COMPLETED', integrity: 'VERIFIED',
      dataset: { symbol, interval: '1h', bars, from: history[0].t, to: history[bars - 1].t, origin: 'PROVIDER+STORE' },
      results: { rows: comparison.rows, note: comparison.note } });
    expect(report.data_hash).toMatch(/^[a-f0-9]{64}$/);
    const saved = await app.inject({ url: experiments, headers: { cookie } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toContainEqual(expect.objectContaining({ id: report.id, kind: 'strategy_comparison' }));

    const trials = comparison.rows.map(row => {
      const trial = experimentDetail(row.experimentId);
      expect(trial).toMatchObject({ kind: 'strategy_walkforward', integrity: 'VERIFIED', data_hash: report.data_hash,
        dataset: report.dataset, results: { strategy: { id: row.strategyId }, outOfSampleAggregate: row.oos } });
      return trial!.results;
    });
    const windows = (results: Experiment['results']) => results.windows.map((window: { from: number; to: number }) => [window.from, window.to]);
    expect(windows(trials[0])).toHaveLength(6);
    for (const trial of trials) {
      expect(trial.costs).toEqual(trials[0].costs);
      expect(windows(trial)).toEqual(windows(trials[0]));
    }

    expect(report.reproduce).toEqual({ ...payload, expectDataHash: report.data_hash });
    const replay = await app.inject({ method: 'POST', url: endpoint, headers: headers(), payload: report.reproduce });
    expect(replay.statusCode, replay.body).toBe(409);
    expect(all('SELECT id FROM research_experiments')).toHaveLength(candidates.length + 1);
    expect(all('SELECT id, status FROM strategies ORDER BY id')).toEqual(strategyStatus);
    for (const table of ['backtests', 'orders', 'fills', 'positions', 'ledger_entries']) {
      expect(all(`SELECT * FROM ${table}`), table).toEqual([]);
    }
  });

  it('rejects unauthorized requests and missing or unsupported history without recording research', async () => {
    expect((await app.inject({ method: 'POST', url: endpoint, payload })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: endpoint, headers: { cookie }, payload })).statusCode).toBe(403);
    await expect(compareStrategies('worker', symbol, '1h', bars)).rejects.toThrow(/owner/i);
    await expect(compareStrategies('owner', symbol, '4h', bars)).rejects.toThrow(/strateg/i);
    await expect(compareStrategies('owner', symbol, '1h', bars)).rejects.toThrow(/1500|history/i);
    expect(all('SELECT id FROM research_experiments')).toEqual([]);
  });

  it('rolls back candidate research and audit entries when the comparison write fails', async () => {
    storeCandles(symbol, '1h', history.slice(0, bars));
    const auditBefore = all('SELECT * FROM audit_log ORDER BY id');
    run(`CREATE TEMP TRIGGER reject_comparison BEFORE INSERT ON research_experiments
      WHEN NEW.kind = 'strategy_comparison' BEGIN SELECT RAISE(ABORT, 'fixture comparison write failure'); END`);

    await expect(compareStrategies('owner', symbol, '1h', bars)).rejects.toThrow('fixture comparison write failure');
    expect(all('SELECT id FROM research_experiments')).toEqual([]);
    expect(all('SELECT * FROM audit_log ORDER BY id')).toEqual(auditBefore);
  });
});
