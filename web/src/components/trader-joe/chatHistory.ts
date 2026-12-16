export const JOE_MESSAGE_LIMIT = 4_000;
// Joe can return long model responses. Keep both the row count and the text rendered per row bounded.
const REPLY_LIMIT = 128_000;
const HISTORY_LIMIT = 100;

type ChatMessage = { id: number; ts: number; role: 'user' | 'assistant'; content: string };
type JoeHistory = { history: ChatMessage[]; llm: boolean; paperReview?: true };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function boundedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function validTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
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
        !validTime(ts) ||
        (role !== 'user' && role !== 'assistant') || !boundedText(content, role === 'user' ? JOE_MESSAGE_LIMIT : REPLY_LIMIT)) return null;
    history.push({ id, ts, role, content });
    previousId = id;
  }
  return { history, llm: data.llm, ...(data.paperReview === true ? { paperReview: true } : {}) };
}

type PaperReview = { source: 'OPENAI' | 'CACHE' | 'LOCAL'; reply: string; asOf: number | null };

export function readPaperReview(raw: unknown): PaperReview | null {
  const data = record(raw);
  if (!data) return null;
  const { source, reply, asOf } = data;
  if (source !== 'OPENAI' && source !== 'CACHE' && source !== 'LOCAL') return null;
  if (!boundedText(reply, 4_000) || !reply.trim()) return null;
  if (!validTime(asOf) && !(source === 'LOCAL' && asOf === null)) return null;
  return { source, reply, asOf };
}

export function readJoeReply(raw: unknown): { reply: string; toolsUsed: string[] } | null {
  const data = record(raw);
  if (!data || !boundedText(data.reply, REPLY_LIMIT)) return null;
  const toolsUsed = Array.isArray(data.toolsUsed) && data.toolsUsed.length <= 512
    ? [...new Set(data.toolsUsed.filter((value: unknown): value is string => boundedText(value, 64)))].slice(0, 32)
    : [];
  return { reply: data.reply, toolsUsed };
}
