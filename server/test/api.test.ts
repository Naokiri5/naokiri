import { seedInstrument, seedBacktestFixture, synthCandles } from './helpers.js';
import { describe, it, expect, beforeAll } from 'vitest';
import { all, closeDb, openDb, run } from '../src/db/db.js';
import { buildApp } from '../src/index.js';
import { DEFAULT_POLICY } from '../src/risk/policy.js';
import { commandMode, JOE_TOOL_NAMES } from '../src/joe/joe.js';
import { getControl, updateControl } from '../src/core/mode.js';
import { failureGate } from '../src/core/ratelimit.js';
import { setStrategyStatus } from '../src/lab/lab.js';
import { STRATEGIES } from '../src/lab/strategies.js';
import { quarantined, releaseQuarantine } from '../src/workers/runtime.js';
import { WORKERS } from '../src/workers/registry.js';
import { getSetting, setSetting } from '../src/core/settings.js';
import { market } from '../src/market/store.js';
import { ingestCandleBatch } from '../src/market/fabric.js';
import { INTERVAL_MS } from '../src/market/types.js';

describe('HTTP API (auth, permissions, release gate)', () => {
  let app: Awaited<ReturnType<typeof buildApp>>; let cookie = '';
  const H = () => ({ cookie, 'x-mia-csrf': '1' });
  beforeAll(async () => { closeDb(); openDb(':memory:'); app = await buildApp(); });
  it('requires auth and a strong passphrase', async () => {
    expect((await app.inject({ url: '/api/shell' })).statusCode).toBe(401);
    // Raw binary bodies are accepted only by the authenticated Academy upload route, never by unauthenticated auth routes.
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.alloc(1024) })).statusCode).toBe(415);
    expect((await app.inject({ method: 'POST', url: '/api/academy/documents', headers: { 'content-type': 'application/octet-stream', 'x-mia-csrf': '1' }, payload: Buffer.from('x') })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: 'short' } })).statusCode).toBe(400);
    const r = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: 'correct horse battery' } });
    expect(r.statusCode).toBe(200); cookie = String(r.headers['set-cookie']).split(';')[0];
    expect(String(r.headers['set-cookie'])).toMatch(/HttpOnly; SameSite=Strict/);
    expect((await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: 'another passphrase' } })).statusCode).toBe(400);
    expect((await app.inject({ url: '/api/shell', headers: { cookie } })).json().display).toBe('READ-ONLY');
  });
  it('rejects state changes without CSRF header', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/emergency/pause', headers: { cookie } })).statusCode).toBe(403);
  });
  it('requires owner step-up to run spot paper, keeps offline operation locked, and allows an authenticated close', async () => {
    const url = '/api/session/paper-spot';
    const post = (path: string, payload = {}, headers = H()) =>
      app.inject({ method: 'POST', url: `${url}/${path}`, headers, payload });
    expect((await app.inject({ url })).statusCode).toBe(401);
    const preflight = await app.inject({ url, headers: { cookie } });
    expect(preflight.statusCode).toBe(200);
    expect(preflight.headers['cache-control']).toBe('no-store');
    expect(preflight.json()).toMatchObject({ canRun: false, canClose: false, mandate: null,
      authorization: { minDurationHours: 1, maxDurationHours: 720 }, snapshot: {
        environment: 'PAPER', marketScope: 'BINANCE_SPOT', session: null, runtimeGeneration: null,
        entry: { status: 'BLOCKED' }, protection: { status: 'UNAVAILABLE', lastCompletedAt: null, expiresAt: null }, lifecycle: [],
      } });
    const mandate = { capitalCeiling: 1_000, durationHours: 24 };
    expect((await post('run', mandate, { cookie, 'x-mia-csrf': '0' })).statusCode).toBe(403);
    expect((await post('run', mandate)).statusCode).toBe(403);
    // Run Session carries the owner's mandate; a missing or out-of-range mandate is rejected before step-up.
    expect((await post('run', { password: 'correct horse battery' })).statusCode).toBe(400);
    expect((await post('run', { ...mandate, durationHours: 721, password: 'correct horse battery' })).statusCode).toBe(400);
    expect((await post('run', { ...mandate, capitalCeiling: -1, password: 'correct horse battery' })).statusCode).toBe(400);
    expect((await post('run', { ...mandate, password: 'correct horse battery' })).statusCode).toBe(409);
    expect((await post('close')).json()).toEqual({ state: 'CLOSED' });
    expect(all('SELECT * FROM brainos_sessions')).toEqual([]);
    failureGate.reset();
  });
  it('serves sanitized process usage and the application cap only to the owner', async () => {
    const url = '/api/connections';
    expect((await app.inject({ url })).statusCode).toBe(401);
    const response = await app.inject({ url, headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const encoded = await app.inject({ url: '/%61pi/connections', headers: { cookie } });
    expect(encoded.statusCode).toBe(200);
    expect(encoded.headers['cache-control']).toBe('no-store');
    const { providers, usage } = response.json();
    expect(usage).toMatchObject({ scope: 'PROCESS', since: expect.any(Number),
      anthropicDailyBudget: { scope: 'SHARED_SQLITE_DATABASE' } });
    expect(usage.providers.map((row: { id: string }) => row.id)).toEqual(providers.map((row: { id: string }) => row.id));
    expect(usage.providers.find((row: { id: string }) => row.id === 'anthropic')).toEqual({
      id: 'anthropic', dispatchedRequests: 0, tokenReportedResponses: 0, reportedInputTokens: null, reportedOutputTokens: null,
    });
    expect((await app.inject({ url: '/api/joe', headers: { cookie } })).json().llm).toBe(false);
    expect((await app.inject({ url: '/api/settings', headers: { cookie } })).json().joe.llm).toBe(false);
  });
  it('requires an authenticated cookie for sampled PAPER soak telemetry and never grants execution authority', async () => {
    const url = '/api/session/paper-soak';
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url, headers: { authorization: 'Bearer not-an-owner-session' } })).statusCode).toBe(401);
    const before = { sessions: all('SELECT * FROM brainos_sessions'), orders: all('SELECT * FROM orders'),
      ledger: all('SELECT * FROM ledger_entries'), audit: all('SELECT * FROM audit_log') };
    const res = await app.inject({ url, headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toMatchObject({ environment: 'PAPER', certified: false, liveAllowed: false,
      continuousOperatingHours: null, verifiedClosedTradeCount: null, independentWatchdogUptimeBps: null, zeroDriftVerified: null });
    expect({ sessions: all('SELECT * FROM brainos_sessions'), orders: all('SELECT * FROM orders'),
      ledger: all('SELECT * FROM ledger_entries'), audit: all('SELECT * FROM audit_log') }).toEqual(before);
  });
  it('policy acceptance and mode changes require step-up; PAPER requires policy; BOUNDED_LIVE is locked', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/control', headers: H(), payload: { mode: 'PAPER', password: 'correct horse battery' } })).json().error).toMatch(/risk policy/);
    expect((await app.inject({ method: 'POST', url: '/api/risk/policy', headers: H(), payload: { policy: DEFAULT_POLICY } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/risk/policy', headers: H(), payload: { policy: DEFAULT_POLICY, password: 'correct horse battery' } })).json().version).toBe(1);
    expect((await app.inject({ method: 'POST', url: '/api/control', headers: H(), payload: { mode: 'PAPER' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/control', headers: H(), payload: { mode: 'PAPER', password: 'correct horse battery' } })).json().mode).toBe('PAPER');
    expect(all('SELECT state, mind FROM brainos_sessions')).toEqual([{ state: 'CLOSED', mind: 'SPOT_PAPER' }]);
    const live = await app.inject({ method: 'POST', url: '/api/control', headers: H(), payload: { mode: 'BOUNDED_LIVE', password: 'correct horse battery' } });
    expect(live.statusCode).toBe(400); expect(live.json().error).toMatch(/BOUNDED_LIVE blocked/);
    expect((await app.inject({ url: '/api/qa', headers: { cookie } })).json().liveAllowed).toBe(false);
  });
  // Ported from PR #117: the module-level legacy-LIVE test does not cover the authenticated HTTP surface.
  it('treats a persisted legacy LIVE mode as read-only through authenticated HTTP', async () => {
    const current = getControl();
    const legacy = { ...current, mode: 'BOUNDED_LIVE' };
    setSetting('control', legacy);
    try {
      const shell = await app.inject({ url: '/api/shell', headers: { cookie } });
      expect(shell.statusCode).toBe(200);
      expect(shell.json()).toMatchObject({ control: { mode: 'OBSERVE' }, display: 'READ-ONLY', liveAllowed: false });
      const denied = await app.inject({ method: 'POST', url: '/api/control', headers: H(), payload: { mode: 'BOUNDED_LIVE', password: 'correct horse battery' } });
      expect(denied.statusCode).toBe(400);
      expect(denied.json().error).toMatch(/BOUNDED_LIVE blocked/);
      expect(getSetting('control', null)).toEqual(legacy);
    } finally { setSetting('control', current); }
  });
  it('shell carries what the status ribbon needs: server clock, live lock, policy limits, engine cadence', async () => {
    const before = Date.now();
    const s = (await app.inject({ url: '/api/shell', headers: { cookie } })).json();
    expect(s.serverTime).toBeGreaterThanOrEqual(before);
    expect(s.liveAllowed).toBe(false); expect(s.gates).toMatch(/live execution LOCKED/);
    const { dailyLossPct, weeklyLossPct, drawdownWarnPct, drawdownHaltPct, maxOpenRiskPct, maxConsecutiveLosses } = DEFAULT_POLICY;
    expect(s.riskLimits).toEqual({ dailyLossPct, weeklyLossPct, drawdownWarnPct, drawdownHaltPct, maxOpenRiskPct, maxConsecutiveLosses });
    expect(s.account).toMatchObject({ weeklyPnlPct: 0, consecutiveLosses: 0, marksMissing: 0 });
    expect(s.scanIntervalMs).toBeGreaterThan(0); expect(s.tickerIntervalMs).toBeGreaterThan(0);
    expect(s.offline).toBe(true); expect(s.bot.running).toBe(false);
    expect(s.dataHealth.stale).toBe(true); expect(s.dataHealth.tickersAt).toBe(0);
  });
  it('deduplicates keyed PAPER allocation requests through the authenticated API', async () => {
    const body = { direction:'DEPOSIT', amount:12.34, requestId:'a0000000-0000-4000-8000-000000000020' };
    const request = () => app.inject({ method:'POST', url:'/api/bot/allocation', headers:H(), payload:body });
    const receiptUrl = `/api/bot/allocation/${body.requestId}`;
    expect((await app.inject({ url: receiptUrl })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/bot/allocation/invalid-id', headers: { cookie } })).statusCode).toBe(400);
    expect((await app.inject({ url: receiptUrl, headers: { cookie } })).json()).toEqual({ status: 'UNCONFIRMED', requestId: body.requestId });
    const before = (await app.inject({ url:'/api/bot', headers:H() })).json().account.cash;
    const first = await request();
    expect(first.statusCode).toBe(200);
    expect(first.json().allocationReceipt).toEqual({ ledgerId: 'allocation_' + body.requestId, replayed: false });
    const financialRows = () => ({ ledger: all('SELECT * FROM ledger_entries'), audit: all('SELECT * FROM audit_log') });
    const committed = financialRows();
    const recovered = await app.inject({ url: receiptUrl, headers: { cookie } });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.headers['cache-control']).toBe('no-store');
    expect(recovered.json()).toEqual({ status: 'BOOKED', ledgerId: 'allocation_' + body.requestId });
    const resolved = await app.inject({ method: 'POST', url: `${receiptUrl}/finalize`, headers: H(), payload: {} });
    expect(resolved.json()).toEqual(recovered.json());
    expect(financialRows()).toEqual(committed);
    const retry = (await request()).json();
    expect(retry.cash).toBeCloseTo(before + 12.34, 8);
    expect(retry.allocationReceipt).toEqual({ ledgerId: 'allocation_' + body.requestId, replayed: true });
    expect((await app.inject({ method:'POST', url:'/api/bot/allocation', headers:H(), payload:{ ...body, amount:13 } })).statusCode).toBe(409);
    expect((await app.inject({ method:'POST', url:'/api/bot/allocation', headers:H(), payload:{ amount:12.34, direction:'WITHDRAW' } })).json().cash).toBeCloseTo(before, 8);
  });
  it('requires owner CSRF to durably cancel an unbooked PAPER allocation and blocks late delivery', async () => {
    const requestId = 'a0000000-0000-4000-8000-000000000021';
    const url = `/api/bot/allocation/${requestId}`;
    expect((await app.inject({ method: 'POST', url: `${url}/finalize`, payload: {} })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `${url}/finalize`, headers: { cookie }, payload: {} })).statusCode).toBe(403);
    const ledgerBefore = all('SELECT * FROM ledger_entries');
    const resolved = await app.inject({ method: 'POST', url: `${url}/finalize`, headers: H(), payload: {} });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json()).toEqual({ status: 'CANCELLED', requestId });
    expect((await app.inject({ url, headers: { cookie } })).json()).toEqual(resolved.json());
    const late = await app.inject({ method: 'POST', url: '/api/bot/allocation', headers: H(), payload: { requestId, amount: 25, direction: 'DEPOSIT' } });
    expect(late.statusCode).toBe(409);
    expect(all('SELECT * FROM ledger_entries')).toEqual(ledgerBefore);
  });
  it('keeps dashboard and portfolio GETs from writing PAPER risk checkpoints', async () => {
    const marks = () => all("SELECT key,value,updated_at FROM settings WHERE key='marks2:paper-bot'");
    const before = marks();
    for (const url of ['/api/shell', '/api/overview', '/api/portfolio', '/api/portfolio']) {
      expect((await app.inject({ url, headers: { cookie } })).statusCode).toBe(200);
    }
    expect(marks()).toEqual(before);
  });
  it('parity witness uses the canonical gates and never presents LIVE as executable', async () => {
    expect((await app.inject({ url: '/api/trading/parity' })).statusCode).toBe(401);
    const response = await app.inject({ url: '/api/trading/parity', headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = response.json();
    expect(body.readOnly).toBe(true);
    expect(body.canonical.risk).toBe('server/src/risk/gate.ts');
    expect(body.canonical.paperOms).toBe('server/src/exec/oms.ts');
    expect(body.demo).toMatchObject({ environment: 'DEMO', mode: 'PAPER', account: 'paper-bot', simulationOnly: true });
    expect(body.live).toMatchObject({ environment: 'LIVE', mode: 'BOUNDED_LIVE', account: null, canPlaceRealOrders: false });
    expect(body.live.unmetGates).toContain('G07');
    expect(body.releaseSummary).toMatch(/live execution LOCKED/);
  });
  it('risk-increasing actions require step-up; risk-reducing ones do not', async () => {
    const password = 'correct horse battery'; const id = STRATEGIES[0].id; const worker = WORKERS[0].id;
    const statusUrl = `/api/lab/strategy/${id}/status`; const releaseUrl = `/api/workers/${worker}/release`;
    const post = (url: string, payload?: object) => app.inject({ method: 'POST', url, headers: H(), payload });
    const snapshot = () => ({
      control: getControl(), strategies: all('SELECT * FROM strategies ORDER BY id'), suspended: getSetting('suspendedStrategies', []), quarantine: [...quarantined].sort(),
      successes: all("SELECT * FROM audit_log WHERE action IN ('control.update','strategy.status','worker.release') ORDER BY id"),
    });
    const denied = async (url: string, payload: object) => {
      for (const password of [undefined, 'incorrect step-up passphrase']) {
        const before = snapshot(); const r = await post(url, { ...payload, password });
        expect(r.statusCode).toBe(403); expect(r.json().error).toMatch(/step-up/); expect(snapshot()).toEqual(before);
        expect(r.body).not.toContain('incorrect step-up passphrase');
      }
    };
    expect((await post('/api/emergency/pause', {})).statusCode).toBe(200);
    expect(getControl().pausedNewOrders).toBe(true);
    await denied('/api/control', { pausedNewOrders: false });
    expect((await post('/api/control', { pausedNewOrders: false, password })).statusCode).toBe(200);
    expect(getControl().pausedNewOrders).toBe(false);
    await denied('/api/control', { pausedNewOrders: false });
    expect((await post('/api/control', { disabledStrategies: [id] })).statusCode).toBe(200);
    await denied('/api/control', { disabledStrategies: [] });
    // An older tab must not undo a concurrent revocation, even with a valid owner step-up.
    const second = STRATEGIES[1].id;
    expect((await post('/api/control', { expectedDisabledStrategies: [id], disabledStrategies: [id, second] })).statusCode).toBe(200);
    const bothDisabled = snapshot();
    const failures = () => all("SELECT id FROM audit_log WHERE action = 'auth.stepup.failed' ORDER BY id");
    const beforeConflict = failures();
    expect((await post('/api/control', { expectedDisabledStrategies: [], disabledStrategies: [id] })).statusCode).toBe(409);
    expect(snapshot()).toEqual(bothDisabled);
    expect((await post('/api/control', { expectedDisabledStrategies: [id], disabledStrategies: [], password })).statusCode).toBe(409);
    expect(snapshot()).toEqual(bothDisabled);
    expect(failures()).toEqual(beforeConflict);
    expect((await post('/api/control', { expectedDisabledStrategies: [id, second], disabledStrategies: [second], password })).statusCode).toBe(200);
    expect(getControl().disabledStrategies).toEqual([second]);
    expect(getControl()).not.toHaveProperty('expectedDisabledStrategies');
    expect((await post('/api/control', { disabledStrategies: [], password })).statusCode).toBe(200);
    expect(getControl().disabledStrategies).toEqual([]);
    expect((await post('/api/emergency/stop', {})).statusCode).toBe(200);
    expect(getControl()).toMatchObject({ emergency: true, pausedNewOrders: true });
    await denied('/api/control', { emergency: false, pausedNewOrders: false });
    expect((await post('/api/control', { emergency: false, pausedNewOrders: false, password })).statusCode).toBe(200);
    expect(getControl()).toMatchObject({ emergency: false, pausedNewOrders: false });

    expect((await post(statusUrl, { status: 'SUSPENDED' })).statusCode).toBe(200);
    await denied(statusUrl, { status: 'PAPER' });
    const noBacktest = await post(statusUrl, { status: 'PAPER', password });
    expect(noBacktest.statusCode).toBe(400); expect(noBacktest.json().error).toMatch(/backtest/);
    // A single out-of-sample trade is a backtest but not evidence: promotion is refused with the qualification reasons.
    seedBacktestFixture(id, { qualifying: false });
    const weak = await post(statusUrl, { status: 'PAPER', password });
    expect(weak.statusCode).toBe(400); expect(weak.json().error).toMatch(/requires strategy qualification: .*INSUFFICIENT_SAMPLE/);
    expect((await app.inject({ url: `/api/lab/strategy/${id}/qualification`, headers: { cookie } })).json()).toMatchObject({ verdict: 'NOT_QUALIFIED', automaticPromotion: false });
    seedBacktestFixture(id);
    expect((await app.inject({ url: `/api/lab/strategy/${id}/qualification`, headers: { cookie } })).json()).toMatchObject({ verdict: 'QUALIFIED' });
    expect((await app.inject({ url: '/api/lab/strategy/nope/qualification', headers: { cookie } })).statusCode).toBe(404);
    expect((await post(statusUrl, { status: 'PAPER', password })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/lab', headers: { cookie } })).json().strategies.find((s: { id: string; status: string }) => s.id === id).status).toBe('PAPER');
    expect((await post(statusUrl, { status: 'PAPER' })).statusCode).toBe(200);
    setSetting('suspendedStrategies', [id]);
    await denied(statusUrl, { status: 'PAPER' });
    expect((await post(statusUrl, { status: 'PAPER', password })).statusCode).toBe(200);
    expect(getSetting<string[]>('suspendedStrategies', [])).not.toContain(id);
    await denied(statusUrl, { status: 'LIVE_CANDIDATE' });
    const beforeLive = snapshot(); const live = await post(statusUrl, { status: 'LIVE_CANDIDATE', password });
    expect(live.statusCode).toBe(400); expect(live.json().error).toMatch(/release-gate/); expect(snapshot()).toEqual(beforeLive);
    for (const status of ['SUSPENDED', 'RETIRED', 'RESEARCH', 'BACKTESTED']) expect((await post(statusUrl, { status })).statusCode).toBe(200);

    quarantined.add(worker);
    try {
      const beforeMissingBody = snapshot();
      expect((await post(releaseUrl)).statusCode).toBe(403); expect(snapshot()).toEqual(beforeMissingBody);
      await denied(releaseUrl, {});
      expect((await post(releaseUrl, { password })).statusCode).toBe(200); expect(quarantined.has(worker)).toBe(false);
      quarantined.add(worker);
      for (const [url, payload] of [['/api/control', { pausedNewOrders: false, password }], [statusUrl, { status: 'PAPER', password }], [releaseUrl, { password }]] as const) {
        const before = snapshot();
        expect((await app.inject({ method: 'POST', url, payload: { ...payload, actor: 'owner' } })).statusCode).toBe(401);
        expect((await app.inject({ method: 'POST', url, headers: { cookie }, payload })).statusCode).toBe(403);
        expect(snapshot()).toEqual(before);
      }
      updateControl('owner', { disabledStrategies: [id] }); const beforeActor = snapshot();
      expect(() => updateControl('trader-joe', { pausedNewOrders: false })).toThrow(/advisory only/);
      expect(() => updateControl('trader-joe', { disabledStrategies: [] })).toThrow(/advisory only/);
      expect(() => updateControl('trader-joe', { disabledStrategies: ['replacement'] })).toThrow(/advisory only/);
      expect(() => setStrategyStatus('trader-joe', id, 'PAPER')).toThrow(/only the owner/);
      expect(() => setStrategyStatus('trader-joe', id, 'RESEARCH')).toThrow(/only the owner/);
      expect(() => releaseQuarantine('trader-joe', worker)).toThrow(/only the owner/);
      expect(snapshot()).toEqual(beforeActor);
      updateControl('owner', { disabledStrategies: [] });
      setStrategyStatus('strategy-health-monitor', id, 'SUSPENDED');
      expect(getSetting<string[]>('suspendedStrategies', [])).toContain(id);
    } finally { quarantined.delete(worker); }
    const audit = JSON.stringify(all('SELECT * FROM audit_log'));
    expect(audit).toContain('auth.stepup.failed'); expect(audit).not.toContain(password); expect(audit).not.toContain('incorrect step-up passphrase');
    expect(JSON.stringify(getControl())).not.toContain('password');
  });
  it('every GET workspace endpoint responds', async () => {
    for (const u of ['/api/overview', '/api/markets', '/api/scanner', '/api/sequence', '/api/intelligence', '/api/risk', '/api/bot', '/api/portfolio', '/api/orders', '/api/journal', '/api/calendar', '/api/lab', '/api/news', '/api/whales', '/api/wallet', '/api/connections', '/api/notifications', '/api/settings', '/api/qa', '/api/audit', '/api/joe', '/api/bubbles', '/api/dex', '/api/fx'])
      expect((await app.inject({ url: u, headers: { cookie } })).statusCode, u).toBe(200);
    const intel = (await app.inject({ url: '/api/intelligence', headers: { cookie } })).json();
    expect(intel.workers).toHaveLength(100); expect(intel.indicatorSpecialists).toHaveLength(50);
  });
  it('sequence diagnostics are authenticated, bounded and not a write path', async () => {
    expect((await app.inject({ url: '/api/sequence' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/sequence?limit=999', headers: { cookie } })).statusCode).toBe(400);
    expect((await app.inject({ url: '/api/sequence?limit=1&limit=2', headers: { cookie } })).statusCode).toBe(400);
    const data = (await app.inject({ url: '/api/sequence?limit=5', headers: { cookie } })).json();
    expect(data.advisoryOnly).toBe(true);
    expect(Array.isArray(data.items)).toBe(true);
    expect((await app.inject({ url: '/api/sequence/nonexistent', headers: { cookie } })).statusCode).toBe(404);
  });
  it('analyzes the existing closed cache and rejects unsupported instrument intervals', async () => {
    seedInstrument('CHARTUSDT');
    const r = await app.inject({ url: '/api/instrument/CHARTUSDT?interval=1h', headers: { cookie } });
    expect(r.statusCode).toBe(200);
    expect(r.json().chartIntelligence).toMatchObject({ status: 'VALID', decision: 'NO TRADE', timeframe: '1h' });
    expect((await app.inject({ url: '/api/instrument/CHARTUSDT?interval=1m', headers: { cookie } })).statusCode).toBe(400);
  });
  it('serves canonical EMA only for admitted closed bars and quarantines conflicting batches', async () => {
    const receivedAt = Date.now();
    const hour = INTERVAL_MS['1h'];
    const formingAt = Math.floor(receivedAt / hour) * hour;
    const { inst } = seedInstrument('EMAUSDT', { nowTs: receivedAt - hour });
    const state = market.deep.get(inst.id)!;
    const engine = state.engines['1h'];
    const candle = { ...engine.candles.at(-1)!, t: formingAt - hour, closeTime: formingAt - 1 };
    const forming = { ...candle, t: formingAt, closeTime: formingAt + hour - 1 };
    const endpoint = '/api/instrument/EMAUSDT?interval=1h';
    const get = async () => (await app.inject({ url: endpoint, headers: { cookie } })).json();
    expect((await app.inject({ url: endpoint })).statusCode).toBe(401);
    expect(ingestCandleBatch(state, '1h', [candle, forming], receivedAt)).toBe(1);
    const response = await get();
    expect(response.emaSeries).toMatchObject({ instrumentId: inst.id, interval: '1h', state: 'AVAILABLE',
      formulaId: 'F02', formulaVersion: '1' });
    expect(response.candles.at(-1)).toMatchObject({ t: formingAt, forming: true });
    expect(response.emaSeries.points).toHaveLength(300);
    expect(response.emaSeries.points.at(-1)).toEqual({ t: candle.t, ema20: engine.last!.ema20,
      ema50: engine.last!.ema50, knownAt: receivedAt });
    expect(response.emaSeries.points.at(-2).knownAt).toBeNull();
    expect(ingestCandleBatch(state, '1h', [{ ...candle, v: candle.v + 1 }, forming], receivedAt)).toBe(0);
    expect((await get()).emaSeries).toMatchObject({ state: 'INTEGRITY_BLOCKED', points: [] });
    expect(ingestCandleBatch(state, '1h', [candle, forming], receivedAt)).toBe(0);
    expect((await get()).emaSeries).toMatchObject({ state: 'AVAILABLE', points: response.emaSeries.points });
    const stale = seedInstrument('STALEEMAUSDT', { nowTs: receivedAt - 5 * hour });
    const staleSeries = (await app.inject({ url: `/api/instrument/${stale.inst.symbol}?interval=1h`, headers: { cookie } })).json().emaSeries;
    expect(staleSeries.state).toBe('STALE');
    expect(staleSeries.points).toHaveLength(300);

    const trend = seedInstrument('ATRREGRESSIONUSDT');
    market.deep.delete(trend.inst.id);
    const admitted = market.deepState(trend.inst);
    expect(ingestCandleBatch(admitted, '1h',
      synthCandles(60, { step: hour, t0: formingAt - 60 * hour, drift: 0.003 }), receivedAt)).toBe(60);
    const trendResponse = (await app.inject({ url: `/api/instrument/${trend.inst.symbol}?interval=1h`, headers: { cookie } })).json();
    expect(trendResponse.chartIntelligence.atrSlope).toMatchObject({
      formulaId: 'F18', formulaVersion: '1', t: candle.t, knownAt: receivedAt,
      atr14: admitted.engines['1h'].last!.atr14,
    });
    expect(trendResponse.chartIntelligence.atrSlope.value).toBeGreaterThan(0);
  });
  it('protects replay, validates intervals, and returns only the visible prefix', async () => {
    const candles = Array.from({ length: 30 }, (_, i) => ({ t: i * 3600000, o: 100, h: 102, l: 98, c: 101, v: 10 }));
    const payload = { instrument: 'fixture', timeframe: '1h', candles, visibleBars: 25 };
    expect((await app.inject({ method: 'POST', url: '/api/chart/replay', payload })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/chart/replay', headers: { cookie }, payload })).statusCode).toBe(403);
    const r = await app.inject({ method: 'POST', url: '/api/chart/replay', headers: H(), payload });
    expect(r.statusCode).toBe(200); expect(r.json().candles).toHaveLength(25);
    expect(r.json().report.decision).toBe('NO TRADE');
    expect((await app.inject({ method: 'POST', url: '/api/chart/replay', headers: H(), payload: { ...payload, timeframe: '1m' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/chart/replay', headers: H(), payload: { ...payload, visibleBars: 31 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/chart/replay', headers: H(), payload: { ...payload, candles: Array(2001).fill(candles[0]) } })).statusCode).toBe(400);
  });
  it('repeated query keys and bad ids are rejected as validation errors, never leaked as database errors', async () => {
    const requests = [
      { url: '/api/decisions?decision=a&decision=b', statuses: [400, 404] },
      { url: '/api/journal?kind=a&kind=b', statuses: [400, 404] },
      { url: '/api/markets/search?q=a&q=b', statuses: [400, 404] },
      // Fastify can reject at parameter parsing (414) or fall through to the static app's API 404.
      { url: `/api/decisions/${'x'.repeat(200)}`, statuses: [404, 414] },
    ];
    for (const { url, statuses } of requests) {
      const r = await app.inject({ url, headers: { cookie } });
      expect(statuses, url).toContain(r.statusCode);
      expect(r.body, url).not.toMatch(/named parameter|SQLITE|sqlite/i);
    }
    const r = await app.inject({ method: 'POST', url: '/api/emergency/pause', headers: { cookie, 'x-mia-csrf': '1' }, payload: { unexpected: true } });
    expect(r.statusCode).toBe(400);
  });
  it('Trader Joe has no order/limit/mode/withdraw tools and refuses such commands', async () => {
    expect([...JOE_TOOL_NAMES].sort()).toEqual(['analyze_instrument', 'explain_decision', 'get_instrument', 'get_large_prints', 'get_market_overview', 'get_news', 'get_opportunities', 'get_portfolio', 'get_risk_status', 'get_status', 'search_knowledge']);
    expect(await commandMode('buy 10 BTC now')).toMatch(/can’t place orders/);
    const before = getControl();
    expect(await commandMode('pause')).toMatch(/Risk Center/);
    const r = await app.inject({ method: 'POST', url: '/api/joe', headers: H(), payload: { message: '[viewing Risk Center] pause' } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ mode: 'COMMAND', reply: expect.stringContaining('Risk Center'), toolsUsed: [] });
    expect(getControl()).toEqual(before);
  });
  it('clearing a paper entry pause does not restore a prior BrainOS session grant', async () => {
    run("UPDATE brainos_sessions SET state='RUNNING', started_at=?", Date.now());
    updateControl('owner', { pausedNewOrders: true });
    const resume = await app.inject({ method: 'POST', url: '/api/control', headers: H(),
      payload: { pausedNewOrders: false, password: 'correct horse battery' } });
    expect(resume.statusCode).toBe(200);
    expect(resume.json().pausedNewOrders).toBe(false);
    expect(all('SELECT state, suspend_reason FROM brainos_sessions')).toEqual([
      { state: 'ENTRY_SUSPENDED_RISK_HALT', suspend_reason: 'RISK_HALT' },
    ]);
  });
});

describe('HTTP hardening (auth gate, validation, error classes, step-up limits)', () => {
  let app: Awaited<ReturnType<typeof buildApp>>; let cookie = ''; const PW = 'hardening passphrase';
  const H = () => ({ cookie, 'x-mia-csrf': '1' });
  beforeAll(async () => {
    closeDb(); openDb(':memory:'); failureGate.reset(); app = await buildApp();
    const r = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: PW } }); cookie = String(r.headers['set-cookie']).split(';')[0];
  });
  it('a percent-encoded path cannot skip the session check', async () => {
    for (const url of ['/%61pi/shell', '/%61pi/audit', '/%2561pi/audit', '/api/%61udit']) {
      const r = await app.inject({ url });
      // 401 (gate), 404 (no route), the 503 'UI not built' page, or — when the UI is built — the public SPA shell
      // (a double-encoded path is not an /api path). What matters is that no API data is ever returned.
      if (r.statusCode === 200) expect(r.headers['content-type'], url).toMatch(/text\/html/);
      expect(r.body, url).not.toContain('"action"');
    }
    expect((await app.inject({ method: 'POST', url: '/%61pi/emergency/stop', headers: { 'x-mia-csrf': '1' } })).statusCode).not.toBe(200);
  });
  it('health stays public with a query string', async () => {
    expect((await app.inject({ url: '/api/health?probe=1' })).statusCode).toBe(200);
  });
  it('invalid query parameters are 400 with a message, not a crash or an empty 200', async () => {
    for (const url of ['/api/instrument/BTCUSDT?interval=5m', '/api/instrument/BTCUSDT?interval=__proto__', '/api/bubbles?limit=abc', '/api/bubbles?minVolume=-1', '/api/discover?minVolume=x', '/api/calendar?month=2026-13', '/api/calendar?month=foo']) {
      const r = await app.inject({ url, headers: { cookie } });
      expect(r.statusCode, url).toBe(400); expect(typeof r.json().error, url).toBe('string');
    }
    expect((await app.inject({ url: '/api/calendar?month=2026-01', headers: { cookie } })).statusCode).toBe(200);
  });
  it('unknown resources are 404 and unknown emergency actions are 404', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/emergency/launch', headers: H(), payload: {} })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/analyze', headers: H(), payload: { symbol: 'NOPEUSDT' } })).statusCode).toBe(404);
  });
  it('acknowledging evidence-integrity findings needs step-up and an exact open finding', async () => {
    const url = '/api/evidence-integrity/acknowledge';
    expect((await app.inject({ url: '/api/evidence-integrity', headers: { cookie } })).json()).toMatchObject({ ok: true, findings: { mismatched: [] } });
    expect((await app.inject({ method: 'POST', url, headers: H(), payload: { records: [{ positionId: 'pos_x', kind: 'MISMATCH', storedHash: 'x', contentHash: null }] } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, headers: H(), payload: { records: [], password: PW } })).statusCode).toBe(400);
    const r = await app.inject({ method: 'POST', url, headers: H(), payload: { records: [{ positionId: 'pos_x', kind: 'MISMATCH', storedHash: 'x', contentHash: 'a'.repeat(64) }], password: PW } });
    expect(r.statusCode).toBe(400); expect(r.json().error).toMatch(/not an open finding/);
    failureGate.reset();
  });
  it('resuming after a pause needs the passphrase', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/control', headers: H(), payload: { pausedNewOrders: true } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/control', headers: H(), payload: { pausedNewOrders: false } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/control', headers: H(), payload: { pausedNewOrders: false, password: PW } })).statusCode).toBe(200);
  });
  it('step-up guesses are rate limited like logins (429 with Retry-After)', async () => {
    failureGate.reset();
    for (let i = 0; i < 5; i++) expect((await app.inject({ method: 'POST', url: '/api/wallet/freeze', headers: H(), payload: { on: false, password: `guess-${i}` } })).statusCode).toBe(403);
    const locked = await app.inject({ method: 'POST', url: '/api/wallet/freeze', headers: H(), payload: { on: false, password: PW } });
    expect(locked.statusCode).toBe(429); expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
    failureGate.reset();
  });
  it('API responses are not cacheable and the CSP forbids framing', async () => {
    const r = await app.inject({ url: '/api/shell', headers: { cookie } });
    expect(r.headers['cache-control']).toBe('no-store');
    expect(String(r.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
  });
});
