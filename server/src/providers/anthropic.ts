import Anthropic from '@anthropic-ai/sdk';
import { config } from '../config.js';
import { record } from '../core/latency.js';
import { isShuttingDown } from '../ops/shutdown.js';
import { reserveAnthropicRequest } from './anthropicBudget.js';
import { registerProvider } from './http.js';
import { recordProviderDispatch, recordProviderModelTokens } from './usage.js';

const ID = 'anthropic';
const API_ORIGIN = 'https://api.anthropic.com';
const TIMEOUT_MS = 30_000;

const info = registerProvider({
  id: ID, name: 'Anthropic Claude API (Trader Joe and Academy)', sourceClass: 'aggregator', markets: ['assistant'],
  license: 'Anthropic Commercial Terms.', realtime: 'REALTIME', requiresCredentials: true,
  status: config.offline ? 'DISABLED' : !config.anthropicApiKey.trim() ? 'PENDING_CREDENTIALS' :
    !config.anthropicDailyRequestLimit ? 'DISABLED' : 'IDLE',
  note: 'Online Claude reasoning requires a server-side API key and a configured application request budget.',
});

export class AnthropicRequestError extends Error {}

function configurationDenial() {
  if (config.offline) return 'Offline mode';
  if (!config.anthropicApiKey.trim()) return 'API credentials unavailable';
  if (isShuttingDown()) return 'Process is draining';
  if (config.anthropicDailyRequestLimit === 0) return 'Application daily request budget is unconfigured';
  if (config.anthropicDailyRequestLimit === null) return 'Application daily request budget is invalid';
  return null;
}

export const anthropicConfigured = () => configurationDenial() === null;

export async function invokeAnthropic(params: Anthropic.Beta.MessageCreateParamsNonStreaming): Promise<Anthropic.Beta.BetaMessage> {
  const denial = configurationDenial();
  if (denial) throw new AnthropicRequestError(denial);
  const reservation = reserveAnthropicRequest();
  if (reservation !== 'RESERVED') {
    throw new AnthropicRequestError(reservation === 'EXHAUSTED' ? 'Application daily request budget exhausted' : 'Application daily request budget unavailable');
  }

  const controller = new AbortController();
  // The SDK's own timer covers receiving headers. Keep the signal active until the body has been parsed.
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const started = performance.now();
  let dispatched = false;
  let response: Anthropic.Beta.BetaMessage;
  try {
    const client = new Anthropic({
      apiKey: config.anthropicApiKey.trim(), baseURL: API_ORIGIN, timeout: TIMEOUT_MS,
      maxRetries: 0, logLevel: 'off', openTelemetry: false,
      fetch(input, init) {
        if (dispatched || controller.signal.aborted || configurationDenial()) throw new Error('Anthropic dispatch refused');
        const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
        if (url.origin !== API_ORIGIN || url.pathname !== '/v1/messages' || url.username || url.password) {
          throw new Error('Anthropic destination refused');
        }
        dispatched = true;
        recordProviderDispatch(ID);
        return fetch(url, { ...init, redirect: 'error' });
      },
    });
    response = await client.beta.messages.create(params, { signal: controller.signal });
    if (!Array.isArray(response?.content)) throw new AnthropicRequestError('Invalid provider response');
  } catch (error) {
    const status = error instanceof Anthropic.APIError ? error.status : undefined;
    const detail = controller.signal.aborted || error instanceof Anthropic.APIConnectionTimeoutError ? 'Request timed out' :
      error instanceof AnthropicRequestError ? error.message :
      typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? `HTTP ${status}` : 'Request failed';
    if (dispatched) {
      info.status = 'DOWN';
      info.lastErrorAt = Date.now();
      info.lastError = detail;
      info.errorCount++;
    }
    throw new AnthropicRequestError(detail);
  } finally {
    clearTimeout(timer);
  }

  const input = response.usage?.input_tokens;
  const output = response.usage?.output_tokens;
  if (Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0) {
    recordProviderModelTokens(ID, { input, output });
  }
  const elapsed = performance.now() - started;
  record(`provider.${ID}`, elapsed);
  Object.assign(info, { status: 'LIVE', lastOkAt: Date.now(), okCount: info.okCount + 1, lastLatencyMs: Math.round(elapsed) });
  return response;
}
