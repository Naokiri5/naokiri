export const JOE_MESSAGE_LIMIT = 4_000;
// Joe can return long model responses. Keep both the row count and the text rendered per row bounded.
const REPLY_LIMIT = 128_000;
const HISTORY_LIMIT = 100;

type ChatMessage = { id: number; ts: number; role: 'user' | 'assistant'; content: string };
type JoeHistory = { history: ChatMessage[]; llm: boolean };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function boundedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

export function readJoeHistory(raw: unknown): JoeHistory | null {
  const data = record(raw);
  if (!data || typeof data.llm !== 'boolean' || !Array.isArray(data.history) || data.history.length > HISTORY_LIMIT) return null;

  const history: ChatMessage[] = [];
  let previousId = 0;
  for (const rawMessage of data.history) {
    const row = record(rawMessage);
    if (!row) return null;
    const { id, ts, role, content } = row;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= previousId ||
        typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts <= 0 || ts > 8.64e15 ||
        (role !== 'user' && role !== 'assistant') || !boundedText(content, role === 'user' ? JOE_MESSAGE_LIMIT : REPLY_LIMIT)) return null;
    history.push({ id, ts, role, content });
    previousId = id;
  }
  return { history, llm: data.llm };
}

export function readJoeReply(raw: unknown): { reply: string; toolsUsed: string[] } | null {
  const data = record(raw);
  if (!data || !boundedText(data.reply, REPLY_LIMIT)) return null;
  const toolsUsed = Array.isArray(data.toolsUsed) && data.toolsUsed.length <= 512
    ? [...new Set(data.toolsUsed.filter((value: unknown): value is string => boundedText(value, 64)))].slice(0, 32)
    : [];
  return { reply: data.reply, toolsUsed };
}
