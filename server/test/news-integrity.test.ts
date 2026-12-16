import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { all, closeDb, run, J } from '../src/db/db.js';
import { market } from '../src/market/store.js';
import { classify, matchAssets, newsContext, recentNews, refreshNews } from '../src/news/news.js';
import { parseRss, searchNews } from '../src/providers/googlenews.js';
import { freshDb } from './helpers.js';

vi.mock('../src/providers/googlenews.js', async (original) => ({
  ...await original<typeof import('../src/providers/googlenews.js')>(),
  searchNews: vi.fn(),
}));

const T = Date.UTC(2026, 10, 16, 11);
const publication = 'Mon, 16 Nov 2026 10:00:00 GMT';
const title = 'Bitcoin crashes amid inflation fears';
const rss = (...items: string[]) => `<?xml version="1.0"?><rss><channel>${items.join('')}</channel></rss>`;
function article(id: string, options: { title?: string; date?: string; url?: string; source?: string; publisherUrl?: string } = {}) {
  return `<item><title>${options.title ?? title}</title><link>${options.url ?? 'https://news.google.com/articles/' + id}</link>
    <guid isPermaLink="false">${id}</guid><pubDate>${options.date ?? publication}</pubDate>
    <source url="${options.publisherUrl ?? 'https://www.reuters.com'}">${options.source ?? 'Reuters'}</source></item>`;
}

describe('news RSS integrity', () => {
  it('requires real timezone-bearing publication time and a safe display URL, never inventing freshness', () => {
    const items = parseRss(rss(article('good'),
      article('missing', { date: '' }), article('invalid', { date: '1' }),
      article('timezone-missing', { date: 'Mon, 16 Nov 2026 10:00:00' }),
      article('future', { date: 'Mon, 16 Nov 2026 11:00:01 GMT' }),
      article('unsafe', { url: 'javascript:alert(1)' }), article('insecure', { url: 'http://news.example/unsafe' }),
      article('userinfo', { url: 'https://user@example.invalid/article' })), T);
    expect(items).toEqual([{ guid: 'good', title, source: 'Reuters', sourceDomain: 'www.reuters.com',
      link: 'https://news.google.com/articles/good', ts: T - 3600_000 }]);
  });
  it('rejects impossible calendar dates, wall times and timezone offsets without Date.parse rollover', () => {
    const malformed = ['31 Feb 2026 10:00:00 GMT', '29 Feb 2026 10:00:00 GMT',
      '31 Apr 2026 10:00:00 GMT', '16 Nov 2026 24:00:00 GMT', '16 Nov 2026 10:60:00 GMT',
      '16 Nov 2026 10:00:60 GMT', '16 Nov 2026 10:00:00 +9999', '16 Nov 2026 10:00:00 -1260',
      'Tue, 16 Nov 2026 10:00:00 GMT'];
    expect(parseRss(rss(...malformed.map((date, i) => article('bad' + i, { date }))), T)).toEqual([]);
    const valid = parseRss(rss(article('east', { date: 'Mon, 16 Nov 2026 18:00:00 +0800' }),
      article('west', { date: 'Mon, 16 Nov 2026 05:00:00 -0500' }),
      article('leap', { date: 'Thu, 29 Feb 2024 10:00:00 UTC' })), T);
    expect(valid.map(({ ts }) => ts)).toEqual([T - 3600_000, T - 3600_000, Date.UTC(2024, 1, 29, 10)]);
  });
  it('rejects DTD/entity declarations and over-budget parser input', () => {
    expect(() => parseRss('<!DOCTYPE rss [<!ENTITY x SYSTEM "file:///does-not-exist">]>' + rss(article('good')), T))
      .toThrow('Unsupported news RSS document');
    expect(() => parseRss(' '.repeat(2 * 1024 * 1024 + 1), T)).toThrow('Unsupported news RSS document');
  });
  it('requires the exact publisher label and asserted domain, not a headline, lookalike or substring', () => {
    expect(classify(title, 'Reuters', 'www.reuters.com')).toMatchObject({ credibility: 'ESTABLISHED_OUTLET', impact: 'HIGH' });
    for (const [headline, label, domain] of [
      [title + ' — Reuters', 'unknown', 'unknown.example'],
      [title, 'Fake Reuters commentary', 'reuters.com'],
      [title, 'Reuters', 'reuters.com.attacker.example'],
      [title, 'Reuters', 'fakereuters.com'],
      [title, 'Reuters', null],
    ] as const) expect(classify(headline, label, domain)).toMatchObject({ credibility: 'UNVERIFIED', impact: 'MEDIUM' });
    const [spoof] = parseRss(rss(article('spoof', { publisherUrl: 'https://reuters.com@attacker.example' })), T);
    expect(spoof.sourceDomain).toBeNull();
    expect(classify(spoof.title, spoof.source, spoof.sourceDomain).credibility).toBe('UNVERIFIED');
  });
});

describe('news observation integrity', () => {
  beforeEach(() => {
    freshDb();
    market.reset();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T);
    vi.mocked(searchNews).mockReset();
  });
  afterEach(() => {
    closeDb(); market.reset(); vi.useRealTimers();
  });
  it('rejects future provider events, stores source evidence, deduplicates and warns only once for matching publishers', async () => {
    const items = parseRss(rss(article('good'), article('spoof', { publisherUrl: 'https://reuters.com.attacker.example' })), T);
    vi.mocked(searchNews).mockResolvedValue([...items, { ...items[0], guid: 'future', ts: T + 1 }]);
    expect(await refreshNews()).toBe(2);
    expect(await refreshNews()).toBe(0);
    expect(all('SELECT id FROM news')).toHaveLength(2);
    expect(all('SELECT id FROM notifications WHERE source = ?', 'news')).toHaveLength(1);
    expect(recentNews().map((n) => n.credibility).sort()).toEqual(['ESTABLISHED_OUTLET', 'UNVERIFIED']);
    expect(newsContext('BTC', T)).toMatchObject({ relevant: 2, negative: 2, highImpactMacro: 1 });
  });
  it('excludes not-yet-observed events and permanently excludes legacy future-dated items', () => {
    const insert = (id: string, ts: number, fetchedAt: number, sourceDomain?: string) => run(
      'INSERT INTO news(id,ts,fetched_at,title,source,impact,assets,credibility) VALUES (?,?,?,?,?,?,?,?)',
      id, ts, fetchedAt, title + ' — Reuters', 'Reuters', 'HIGH', J({ assets: ['BTC'], sourceDomain }), 'ESTABLISHED_OUTLET');
    insert('available', T - 60_000, T - 10_000, 'reuters.com');
    insert('legacy-spoof', T - 60_000, T - 1);
    run('UPDATE news SET url = ? WHERE id = ?', 'javascript:alert(1)', 'legacy-spoof');
    insert('not-yet-observed', T - 1000, T + 1, 'reuters.com');
    insert('future-dated', T + 1000, T, 'reuters.com');
    vi.setSystemTime(T + 10_000);
    expect(recentNews(100, 86400_000, T).map(({ id }) => id)).toEqual(['available', 'legacy-spoof']);
    expect(recentNews(100, 86400_000, T)[1]).toMatchObject({ credibility: 'UNVERIFIED', impact: 'MEDIUM', url: '' });
    expect(newsContext('BTC', T)).toMatchObject({ relevant: 2, highImpactMacro: 1 });
    expect(recentNews().map(({ id }) => id)).not.toContain('future-dated');
    expect(recentNews().map(({ id }) => id)).toContain('not-yet-observed');
  });
  it('treats provider symbols as data rather than regex programs', () => {
    const base = { id: 'test', name: 'Unknown Token', price: 1, marketCap: 1, rank: 1, volume: 1, change24h: 0, image: '' };
    market.cg.set('bad', { ...base, symbol: '[a-' });
    market.cg.set('wildcard', { ...base, symbol: '.*.*' });
    market.cg.set('good', { ...base, symbol: 'SOL' });
    expect(matchAssets('Bitcoin and SOL trading update')).toEqual(['SOL', 'BTC']);
  });
});
