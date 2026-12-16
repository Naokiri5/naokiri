import { XMLParser } from 'fast-xml-parser';
import { fetchProvider, registerProvider, setRateLimit } from './http.js';
registerProvider({
  hosts: ['news.google.com'],
  id: 'googlenews', name: 'Google News RSS', sourceClass: 'news', markets: ['all'],
  license: 'RESTRICTED: feed terms permit personal, non-commercial feed-reader use only. Replace with a licensed news API before commercial use.',
  realtime: 'NEAR_REALTIME', requiresCredentials: false,
});
setRateLimit('googlenews', 10);
const parser = new XMLParser({ ignoreAttributes: false, parseTagValue: false });
export interface RssItem { title: string; link: string; source: string; ts: number; guid: string; sourceDomain: string | null }
export async function searchNews(q: string): Promise<RssItem[]> {
  const xml = await fetchProvider('googlenews', `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`, { as: 'text' });
  return parseRss(xml);
}
/** RSS links are display-only. Never fetch an item's link or asserted source URL. */
function httpsUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 4096 || !/^https:\/\//i.test(value) || /[\x00-\x20\x7f\\]/.test(value)) return null;
  const url = URL.parse(value);
  return url?.protocol === 'https:' && !url.username && !url.password && !url.port ? url : null;
}
export function isSafeNewsUrl(value: unknown): value is string { return httpsUrl(value) !== null; }
function xmlText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && '#text' in value && typeof value['#text'] === 'string') return value['#text'];
  return '';
}
const RSS_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const RSS_WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
/** Parse the explicit timezone and validate calendar bounds before converting
 * to UTC. Date.parse alone silently rolls invalid dates and offsets forward. */
function publicationTimestamp(value: string): number {
  const match = /^(?:([a-z]{3}),\s*)?(\d{1,2})\s+([a-z]{3})\s+(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s+(GMT|UTC|[+-]\d{4})$/i.exec(value);
  if (!match) return NaN;
  const [, weekday, dayText, monthText, yearText, hourText, minuteText, secondText = '0', zone] = match;
  const day = Number(dayText), month = RSS_MONTHS.indexOf(monthText.toLowerCase()), year = Number(yearText);
  const hour = Number(hourText), minute = Number(minuteText), second = Number(secondText);
  if (year < 1970 || month < 0 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return NaN;
  const wall = new Date(Date.UTC(year, month, day, hour, minute, second));
  if (wall.getUTCMonth() !== month || wall.getUTCDate() !== day ||
      (weekday && RSS_WEEKDAYS[wall.getUTCDay()] !== weekday.toLowerCase())) return NaN;
  let offset = 0;
  if (zone[0] === '+' || zone[0] === '-') {
    const hours = Number(zone.slice(1, 3)), minutes = Number(zone.slice(3));
    if (hours > 23 || minutes > 59) return NaN;
    offset = (zone[0] === '-' ? -1 : 1) * (hours * 60 + minutes) * 60_000;
  }
  return wall.getTime() - offset;
}
export function parseRss(xml: string, observedAt = Date.now()): RssItem[] {
  // Reject DTD/entity declarations before decoding. This bounds parser input,
  // not the upstream transport size (owned by the shared provider fetcher).
  if (typeof xml !== 'string' || Buffer.byteLength(xml) > 2 * 1024 * 1024 || /<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml))
    throw new Error('Unsupported news RSS document');
  if (!Number.isSafeInteger(observedAt) || observedAt <= 0) return [];
  const doc = parser.parse(xml);
  const items = doc?.rss?.channel?.item ?? [];
  const result: RssItem[] = [];
  for (const item of (Array.isArray(items) ? items : [items]).slice(0, 200) as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const it = item as Record<string, unknown>;
    const title = xmlText(it.title).trim().slice(0, 400);
    const link = xmlText(it.link);
    const publishedAt = xmlText(it.pubDate).trim();
    const ts = publicationTimestamp(publishedAt);
    // Publication time is evidence, not a cache timestamp: don't invent it from
    // the receipt clock or allow a future item into current context.
    if (!title || !isSafeNewsUrl(link) || !Number.isSafeInteger(ts) || ts <= 0 || ts > observedAt) continue;
    const sourceUrl = it.source && typeof it.source === 'object' && '@_url' in it.source ? it.source['@_url'] : null;
    result.push({ title, link, ts, source: xmlText(it.source).trim().slice(0, 160),
      guid: xmlText(it.guid).slice(0, 4096) || link, sourceDomain: httpsUrl(sourceUrl)?.hostname ?? null });
  }
  return result;
}
