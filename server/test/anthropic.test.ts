import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { closeDb, getDb, isDbOpen, openDb, readOnlySnapshot, run, tx } from '../src/db/db.js';
import { askJoe } from '../src/joe/joe.js';
import { claudeReasoner } from '../src/knowledge/claudeReasoner.js';
import { anthropicBudgetView } from '../src/providers/anthropicBudget.js';
import { provider } from '../src/providers/http.js';
import { providerUsageSnapshot } from '../src/providers/usage.js';

const settings = { ...config };
const question = 'How can you help?';
const passages = [{ n: 1, chunkId: 'fixture-chunk', source: 'Fixture source', text: 'A research passage.' }];
const usageKey = 'provider.anthropic.dailyRequests';
let dir: string | undefined;

function openPersistentFixture(limit: number) {
  config.offline = false;
  config.anthropicApiKey = 'fixture-value';
  config.anthropicDailyRequestLimit = limit;
  dir = mkdtempSync(join(tmpdir(), 'mia-anthropic-'));
  const file = join(dir, 'mia.db');
  openDb(file);
  return file;
}

function reply(usage: unknown = undefined) {
  return Response.json({ content: [{ type: 'text', text: 'A research passage [1].' }], stop_reason: 'end_turn', usage });
}

const metered = () => providerUsageSnapshot(['anthropic']).providers[0];

afterEach(() => {
  Object.assign(config, settings);
  closeDb();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Anthropic invocation', () => {
  it('keeps Joe and Academy offline even with a configured key', async () => {
    config.anthropicApiKey = 'fixture-value';
    config.anthropicDailyRequestLimit = 2;
    config.offline = true;
    openDb(':memory:');
    const transport = vi.fn(async () => reply());
    vi.stubGlobal('fetch', transport);

    expect((await askJoe(question)).mode).toBe('COMMAND');
    expect(claudeReasoner.available()).toBe(false);
    await expect(claudeReasoner.answer(question, passages)).rejects.toThrow(/offline/i);
    expect(transport).not.toHaveBeenCalled();
  });

  it('defaults to local results without a cap or API key', async () => {
    openPersistentFixture(0);
    const transport = vi.fn(async () => reply());
    vi.stubGlobal('fetch', transport);

    expect(anthropicBudgetView()).toEqual({ scope: 'SHARED_SQLITE_DATABASE', state: 'UNCONFIGURED', limit: null, used: null, resetsAt: null });
    expect((await askJoe(question)).mode).toBe('COMMAND');
    expect(claudeReasoner.available()).toBe(false);
    await expect(claudeReasoner.answer(question, passages)).rejects.toThrow(/unconfigured/i);
    config.anthropicApiKey = '';
    config.anthropicDailyRequestLimit = 2;
    await expect(claudeReasoner.answer(question, passages)).rejects.toThrow(/credentials/i);
    expect(anthropicBudgetView()).toMatchObject({ used: 0 });
    expect(transport).not.toHaveBeenCalled();
  });

  it('shares committed Joe and Academy reservations across a reopen and resets at UTC midnight', async () => {
    const file = openPersistentFixture(2);
    vi.useFakeTimers({ toFake: ['Date'] });
    const midnight = Date.parse('2026-12-06T00:00:00Z');
    vi.setSystemTime(midnight - 60_000);
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://example.invalid');
    const before = metered();
    const seen: unknown[] = [];
    const transport = vi.fn(async (url: URL, init: RequestInit) => {
      expect(url.origin).toBe('https://api.anthropic.com');
      expect(url.pathname).toBe('/v1/messages');
      expect(init.redirect).toBe('error');
      const witness = new DatabaseSync(file, { readOnly: true });
      try {
        seen.push(witness.prepare('SELECT value FROM settings WHERE key=?').get(usageKey)?.value);
      } finally { witness.close(); }
      return reply(transport.mock.calls.length === 1 ? { input_tokens: 7, output_tokens: 3 } : { input_tokens: -99, output_tokens: 5 });
    });
    vi.stubGlobal('fetch', transport);

    expect((await askJoe(question)).mode).toBe('LLM');
    closeDb();
    openDb(file);
    expect(anthropicBudgetView()).toMatchObject({ state: 'AVAILABLE', used: 1, resetsAt: midnight });
    await expect(claudeReasoner.answer(question, passages)).resolves.toMatchObject({ grounded: true, citations: [1] });
    expect(seen.map((value) => JSON.parse(String(value)))).toEqual([
      { version: 1, dayStart: midnight - 86_400_000, used: 1 }, { version: 1, dayStart: midnight - 86_400_000, used: 2 },
    ]);
    expect(anthropicBudgetView()).toMatchObject({ state: 'EXHAUSTED', used: 2 });
    await expect(claudeReasoner.answer(question, passages)).rejects.toThrow(/budget exhausted/i);
    expect(provider('anthropic')?.status).toBe('LIVE');
    expect(transport).toHaveBeenCalledTimes(2);
    expect(metered()).toMatchObject({ dispatchedRequests: before.dispatchedRequests + 2,
      tokenReportedResponses: before.tokenReportedResponses + 1,
      reportedInputTokens: (before.reportedInputTokens ?? 0) + 7,
      reportedOutputTokens: (before.reportedOutputTokens ?? 0) + 3 });

    vi.setSystemTime(midnight);
    expect(anthropicBudgetView()).toMatchObject({ state: 'AVAILABLE', used: 0, resetsAt: midnight + 86_400_000 });
    await expect(claudeReasoner.answer(question, passages)).resolves.toMatchObject({ grounded: true });
    vi.setSystemTime(midnight - 1);
    expect(anthropicBudgetView()).toMatchObject({ state: 'UNAVAILABLE', used: null });
    await expect(claudeReasoner.answer(question, passages)).rejects.toThrow(/budget unavailable/i);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('fails closed on missing durable storage, corrupted usage and nested transactions', async () => {
    const file = openPersistentFixture(3);
    const before = { ...provider('anthropic') };
    const transport = vi.fn(async () => reply());
    vi.stubGlobal('fetch', transport);

    closeDb();
    await expect(claudeReasoner.answer(question, passages)).rejects.toThrow(/budget unavailable/i);
    expect(isDbOpen()).toBe(false);
    openDb(':memory:');
    await expect(claudeReasoner.answer(question, passages)).rejects.toThrow(/budget unavailable/i);
    closeDb();
    openDb(file);
    await expect(tx(() => claudeReasoner.answer(question, passages))).rejects.toThrow(/budget unavailable/i);
    const inReadonly = readOnlySnapshot(() => ({ call: claudeReasoner.answer(question, passages) }));
    await expect(inReadonly.call).rejects.toThrow(/budget unavailable/i);
    expect(anthropicBudgetView()).toMatchObject({ state: 'AVAILABLE', used: 0 });
    for (const corrupt of ['null', '{', '{"version":1,"dayStart":0,"used":-1}']) {
      run('INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES (?,?,?)', usageKey, corrupt, 1);
      expect(anthropicBudgetView()).toMatchObject({ state: 'UNAVAILABLE', used: null });
      await expect(claudeReasoner.answer(question, passages)).rejects.toThrow(/budget unavailable/i);
    }
    expect(transport).not.toHaveBeenCalled();
    expect(provider('anthropic')).toEqual(before);
  });

  it('leaves a competing SQLite writer alone and restores the engine busy timeout', async () => {
    const file = openPersistentFixture(2);
    const transport = vi.fn(async () => reply());
    vi.stubGlobal('fetch', transport);
    getDb().exec('PRAGMA busy_timeout=3000');
    const competitor = new DatabaseSync(file);
    try {
      competitor.exec('BEGIN IMMEDIATE');
      const started = performance.now();
      await expect(claudeReasoner.answer(question, passages)).rejects.toThrow(/budget unavailable/i);
      expect(performance.now() - started).toBeLessThan(1_500);
      expect(getDb().prepare('PRAGMA busy_timeout').get()?.timeout).toBe(3000);
      expect(anthropicBudgetView()).toMatchObject({ used: 0 });
      expect(transport).not.toHaveBeenCalled();
    } finally { competitor.close(); }
    await expect(claudeReasoner.answer(question, passages)).resolves.toMatchObject({ grounded: true });
    expect(anthropicBudgetView()).toMatchObject({ used: 1 });
  });

  it('keeps failed reservations, avoids SDK retries and sanitizes provider response errors', async () => {
    openPersistentFixture(1);
    const before = metered();
    const transport = vi.fn(async () => Response.json({ error: { message: 'sensitive provider body' } }, { status: 503 }));
    vi.stubGlobal('fetch', transport);

    await expect(claudeReasoner.answer(question, passages)).rejects.toThrow(/^HTTP 503$/);
    expect(provider('anthropic')).toMatchObject({ status: 'DOWN', lastError: 'HTTP 503' });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(anthropicBudgetView()).toMatchObject({ state: 'EXHAUSTED', used: 1 });
    await expect(claudeReasoner.answer(question, passages)).rejects.toThrow(/budget exhausted/i);
    expect(metered()).toMatchObject({ dispatchedRequests: before.dispatchedRequests + 1, tokenReportedResponses: before.tokenReportedResponses });
  });

  it('aborts a stalled response body within the hard deadline', async () => {
    openPersistentFixture(2);
    vi.useFakeTimers();
    const transport = vi.fn(async (_url: URL, init: RequestInit) => new Response(new ReadableStream({
      start(stream) { init.signal!.addEventListener('abort', () => stream.error(new Error('transport body aborted')), { once: true }); },
    }), { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', transport);

    const rejected = expect(claudeReasoner.answer(question, passages)).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(anthropicBudgetView()).toMatchObject({ used: 1 });
  });

  it('disables Claude alone when the request limit environment value is invalid', async () => {
    openPersistentFixture(1);
    vi.stubEnv('MIA_ANTHROPIC_DAILY_REQUEST_LIMIT', 'invalid-limit');
    vi.resetModules();
    const { config: freshConfig } = await import('../src/config.js');
    expect(freshConfig.anthropicDailyRequestLimit).toBeNull();
    config.anthropicDailyRequestLimit = freshConfig.anthropicDailyRequestLimit;
    const transport = vi.fn(async () => reply());
    vi.stubGlobal('fetch', transport);

    expect(anthropicBudgetView()).toMatchObject({ state: 'UNAVAILABLE', limit: null, used: null });
    expect((await askJoe(question)).mode).toBe('COMMAND');
    expect(claudeReasoner.available()).toBe(false);
    expect(transport).not.toHaveBeenCalled();
  });
});
