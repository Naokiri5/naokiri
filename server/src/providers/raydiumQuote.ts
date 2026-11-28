import { fetchProvider, ProviderError, registerProvider, setRateLimit } from './http.js';
import { isSolanaAddress, WRAPPED_SOL_MINT } from './solanaAddress.js';

const PROVIDER = 'raydium-quote';
const ENDPOINT = 'https://transaction-v1.raydium.io/compute/swap-base-in';
const MAX_QUOTE_RESPONSE_BYTES = 65_536;
const MAX_ROUTE_HOPS = 8;
const MAX_U64 = 18_446_744_073_709_551_615n;
export const FAST_ROUTE_QUOTE_INPUT_LAMPORTS = '1000000';
export const FAST_ROUTE_QUOTE_MAX_AGE_MS = 30_000;
export const FAST_ROUTE_QUOTE_SLIPPAGE_BPS = 50;

registerProvider({
  id: PROVIDER, name: 'Raydium (indicative routing quotes)', sourceClass: 'dex', markets: ['crypto-dex'],
  license: 'Raydium public Trade API terms apply.', realtime: 'NEAR_REALTIME',
  requiresCredentials: false, hosts: ['transaction-v1.raydium.io'],
  note: 'Indicative round-trip research quotes from the public compute endpoint.',
});
setRateLimit(PROVIDER, 12);

export interface FastQuoteLeg {
  inputMint: string;
  outputMint: string;
  inputAmount: string;
  outputAmount: string;
  minimumOutputAmount: string;
  poolIds: string[];
}

/** An indicative two-leg provider quote for FAST research. */
export interface FastRoundTripQuote {
  source: 'RAYDIUM_COMPUTE';
  mintAddress: string;
  checkedAt: number;
  completedAt: number;
  buy: FastQuoteLeg;
  sell: FastQuoteLeg;
}

const asObject = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const positiveAtomic = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= MAX_U64;
const invalidQuote = () => new ProviderError(PROVIDER, 'invalid exact-input quote response');
const quoteFloor = (amount: string) => BigInt(amount) * BigInt(10_000 - FAST_ROUTE_QUOTE_SLIPPAGE_BPS) / 10_000n;

function quotePools(raw: unknown, inputMint: string, outputMint: string): string[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_ROUTE_HOPS) throw invalidQuote();
  const pools: string[] = [];
  const traversed = new Set([inputMint]);
  let current = inputMint;
  for (const row of raw) {
    const hop = asObject(row);
    if (!hop || hop.inputMint !== current || !isSolanaAddress(hop.outputMint) || !isSolanaAddress(hop.poolId)
        || traversed.has(hop.outputMint) || pools.includes(hop.poolId)) throw invalidQuote();
    current = hop.outputMint;
    traversed.add(current);
    pools.push(hop.poolId);
  }
  if (current !== outputMint) throw invalidQuote();
  return pools;
}

async function fetchQuoteLeg(inputMint: string, outputMint: string, amount: string): Promise<FastQuoteLeg | null> {
  const query = new URLSearchParams({
    inputMint, outputMint, amount, slippageBps: String(FAST_ROUTE_QUOTE_SLIPPAGE_BPS), txVersion: 'V0',
  });
  const envelope = asObject(await fetchProvider(PROVIDER, ENDPOINT + '?' + query, {
    timeoutMs: 4_000, maxJsonBytes: MAX_QUOTE_RESPONSE_BYTES, rejectRedirects: true,
  }));
  if (envelope?.success === false && envelope.msg === 'ROUTE_NOT_FOUND') return null;
  const data = asObject(envelope?.data);
  if (envelope?.success !== true || envelope.version !== 'V1' || envelope.transaction != null || !data ||
      data.transaction != null || data.swapType !== 'BaseIn' || data.inputMint !== inputMint ||
      data.outputMint !== outputMint || data.inputAmount !== amount ||
      (data.actualInputAmount !== undefined && data.actualInputAmount !== amount) ||
      (data.referrerAmount !== undefined && data.referrerAmount !== '0') ||
      data.slippageBps !== FAST_ROUTE_QUOTE_SLIPPAGE_BPS || !positiveAtomic(data.outputAmount) ||
      !positiveAtomic(data.otherAmountThreshold) || BigInt(data.otherAmountThreshold) !== quoteFloor(data.outputAmount)) {
    throw invalidQuote();
  }
  return {
    inputMint, outputMint, inputAmount: amount, outputAmount: data.outputAmount,
    minimumOutputAmount: data.otherAmountThreshold, poolIds: quotePools(data.routePlan, inputMint, outputMint),
  };
}

/** Quote the return leg at the first quote's minimum output, using exact atomic units throughout. */
export async function fetchFastRoundTripQuote(mint: string): Promise<FastRoundTripQuote | null> {
  if (!isSolanaAddress(mint) || mint === WRAPPED_SOL_MINT) throw new ProviderError(PROVIDER, 'invalid route mint');
  const checkedAt = Date.now();
  const buy = await fetchQuoteLeg(WRAPPED_SOL_MINT, mint, FAST_ROUTE_QUOTE_INPUT_LAMPORTS);
  if (!buy) return null;
  const sellRequestedAt = Date.now();
  if (sellRequestedAt < checkedAt || sellRequestedAt - checkedAt >= FAST_ROUTE_QUOTE_MAX_AGE_MS)
    throw new ProviderError(PROVIDER, 'expired quote observation');
  const sell = await fetchQuoteLeg(mint, WRAPPED_SOL_MINT, buy.minimumOutputAmount);
  if (!sell) return null;
  const completedAt = Date.now();
  if (completedAt < sellRequestedAt || completedAt - checkedAt >= FAST_ROUTE_QUOTE_MAX_AGE_MS)
    throw new ProviderError(PROVIDER, 'expired quote observation');
  return { source: 'RAYDIUM_COMPUTE', mintAddress: mint, checkedAt, completedAt, buy, sell };
}
