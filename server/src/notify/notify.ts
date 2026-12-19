import { run, all } from '../db/db.js';
import { uid } from '../core/util.js';
import { bus } from '../core/bus.js';
import { config } from '../config.js';
import { fetchProvider, provider } from '../providers/http.js';
import { getSetting } from '../core/settings.js';

/** Part 6.5 / 13.3 notifications: in-app always; Telegram if configured. Never includes secrets. */
export type Severity = 'INFO' | 'WARNING' | 'CRITICAL';
export type NotifyPrefs = { telegramMinSeverity: string; quietHoursUtc: null | [number, number] };
export const DEFAULT_NOTIFY_PREFS: NotifyPrefs = { telegramMinSeverity: 'WARNING', quietHoursUtc: null };

/** One notification row and whether Telegram should be sent, shared by both stores. */
export function notificationRecord(severity: Severity, title: string, body: string, source: string, prefs: NotifyPrefs, ts: number) {
  const wantsTg = !!(config.telegramBotToken && config.telegramChatId) && rank(severity) >= rank(prefs.telegramMinSeverity as Severity) && !inQuiet(prefs.quietHoursUtc, severity);
  const delivery = { inApp: 'DELIVERED', telegram: wantsTg ? 'PENDING' : config.telegramBotToken ? 'SKIPPED' : 'NOT_CONFIGURED' };
  const row = { id: uid('ntf'), ts, severity, title: title.slice(0, 200), body: body.slice(0, 1000), source, delivery: JSON.stringify(delivery) };
  return { row, wantsTg, event: { id: row.id, ts, severity, title, body, source }, telegramText: `[MIA ${severity}] ${title}\n${body}` };
}

export function notify(severity: Severity, title: string, body = '', source = 'system') {
  const n = notificationRecord(severity, title, body, source, getSetting('notifyPrefs', DEFAULT_NOTIFY_PREFS), Date.now());
  const r = n.row;
  run('INSERT INTO notifications(id,ts,severity,title,body,source,delivery) VALUES (?,?,?,?,?,?,?)', r.id, r.ts, r.severity, r.title, r.body, r.source, r.delivery);
  bus.publish('notification', n.event);
  if (n.wantsTg) sendTelegram(n.telegramText, status => run("UPDATE notifications SET delivery=json_set(delivery,'$.telegram',?) WHERE id=?", status, r.id)).catch(() => {});
  return r.id;
}

/** Send the Telegram copy, then record the outcome through the store's own update. */
export async function sendTelegram(text: string, record: (status: 'DELIVERED' | 'FAILED') => unknown | Promise<unknown>) {
  let status: 'DELIVERED' | 'FAILED' = 'FAILED';
  try {
    if (provider('telegram')) {
      const url = `https://api.telegram.org/bot${config.telegramBotToken}/sendMessage?chat_id=${encodeURIComponent(config.telegramChatId)}&text=${encodeURIComponent(text.slice(0, 3500))}`;
      await fetchProvider('telegram', url); status = 'DELIVERED';
    }
  } catch { status = 'FAILED'; }
  await record(status);
}
const rank = (s: Severity) => ({ INFO: 0, WARNING: 1, CRITICAL: 2 })[s];
function inQuiet(q: [number, number] | null, s: Severity) { if (!q || s === 'CRITICAL') return false; const h = new Date().getUTCHours(); return q[0] <= q[1] ? h >= q[0] && h < q[1] : h >= q[0] || h < q[1]; }
export const listNotifications = (limit = 200) => all('SELECT * FROM notifications ORDER BY ts DESC LIMIT ?', limit);
/** Mark one notification read, or all when `id` is exactly undefined. A falsy-but-present id no longer marks everything. */
export const markRead = (id?: string) => (id === undefined ? run('UPDATE notifications SET read=1') : run('UPDATE notifications SET read=1 WHERE id=?', id));
