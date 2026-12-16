import { z } from 'zod';
import { config } from '../config.js';
import { getControl } from '../core/mode.js';
import { dbFilePath } from '../db/db.js';
import { isShuttingDown } from '../ops/shutdown.js';
import { fetchProvider, provider, registerProvider } from './http.js';
import { reserveProviderRequest } from './requestBudget.js';
import { recordProviderModelTokens } from './usage.js';

const ID = 'openai';
const cutoff = z.iso.datetime();
const count = z.number().int().min(0).max(20);
// Explicit allowlist at the egress boundary. Never serialize a report or a chat message.
const counts = z.object({
  paperTrade: count, rejected: count, waiting: count, monitoring: count, insufficientData: count,
  ownerReview: count, riskDenied: count, riskReview: count, riskAllowed: count,
}).strict();
export type PaperCounts = z.infer<typeof counts>;

export function paperReviewScope() {
  const file = dbFilePath();
  if (!file || config.offline || isShuttingDown() || !config.openaiApiKey.trim() ||
      !config.openaiDailyRequestLimit || !config.openaiTotalRequestLimit) return null;
  const stop = cutoff.safeParse(config.openaiStopAt);
  if (!stop.success || !(Date.parse(stop.data) > Date.now())) return null;
  const control = getControl();
  if (control.mode !== 'PAPER' || control.emergency !== false || control.pausedNewOrders !== false ||
      !Number.isSafeInteger(control.updatedAt) || control.updatedAt <= 0 || control.updatedAt > Date.now()) return null;
  return { file, since: control.updatedAt };
}

type PaperScope = NonNullable<ReturnType<typeof paperReviewScope>>;

export function isCurrentPaperScope(scope: PaperScope) {
  try {
    const current = paperReviewScope();
    return current?.file === scope.file && current.since === scope.since;
  } catch { return false; }
}

const response = z.object({
  status: z.literal('completed'),
  output: z.tuple([z.object({
    type: z.literal('message'), role: z.literal('assistant'), status: z.literal('completed'),
    content: z.tuple([z.object({ type: z.literal('output_text'), text: z.string().trim().min(1).max(1200) })]),
  })]),
});
function decode(raw: unknown) {
  const report = z.object({ usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }) }).safeParse(raw);
  if (report.success) {
    const usage = report.data.usage;
    recordProviderModelTokens(ID, { input: usage.input_tokens, output: usage.output_tokens });
  }
  return response.parse(raw).output[0].content[0].text;
}

export async function explainPaperCounts(data: PaperCounts, scope: PaperScope): Promise<string> {
  const input = JSON.stringify(counts.parse(data));
  if (!provider(ID)) registerProvider({
    id: ID, name: 'OpenAI (Trader Joe PAPER review)', sourceClass: 'aggregator', markets: ['assistant'],
    license: 'OpenAI API terms', realtime: 'REALTIME', requiresCredentials: true, hosts: ['api.openai.com'],
    note: 'Owner-requested historical counts only. No trading authority.',
  });
  return fetchProvider(ID, 'https://api.openai.com/v1/responses', {
    headers: { authorization: 'Bearer ' + config.openaiApiKey }, timeoutMs: 8000,
    jsonRpc: {
      authorizeDispatch() {
        return isCurrentPaperScope(scope) &&
          reserveProviderRequest('provider.openai.dailyRequests', config.openaiDailyRequestLimit, config.openaiTotalRequestLimit) === 'RESERVED';
      },
      request: {
        model: 'gpt-6-luna', store: false, reasoning: { effort: 'none' }, max_output_tokens: 160,
        instructions: 'Explain a historical PAPER decision sample in two short sentences. Risk counts overlap decisions, and absent risk checks are unknown. Decisions are not fills. Describe the main pattern and one record worth checking. No invented causes, forecasts, trading advice, links or commands.',
        input,
      },
      maxResponseBytes: 16_384, decode,
    },
  });
}
