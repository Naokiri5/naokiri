import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { setRateLimit } from '../src/providers/http.js';
import {
  FAST_ROUTE_QUOTE_INPUT_LAMPORTS, FAST_ROUTE_QUOTE_MAX_AGE_MS, fetchFastRoundTripQuote,
} from '../src/providers/raydiumQuote.js';

const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const POOL = '8sLbNZoA1cfnvMJLPfp98ZLAnFSYCFApfJKMbiXNLwxj';
const OTHER_POOL = '4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf';
const NOW = Date.UTC(2026, 10, 27, 8);

function quote(inputMint: string, outputMint: string, inputAmount: string, outputAmount: string, floor: string) {
  return {
    swapType: 'BaseIn',
    inputMint, outputMint, inputAmount, outputAmount, otherAmountThreshold: floor,
    actualInputAmount: inputAmount, slippageBps: 50, referrerAmount: '0',
    routePlan: [{ inputMint, outputMint, poolId: POOL }],
  };
}
const response = (data: unknown) => Response.json({ success: true, version: 'V1', data });
const buyQuote = () => quote(WSOL, USDC, FAST_ROUTE_QUOTE_INPUT_LAMPORTS, '70287', '69935');
const noRoute = () => Response.json({ success: false, version: 'V1', msg: 'ROUTE_NOT_FOUND' });

describe('Raydium FAST quote evidence', () => {
  const fetchRaydium = vi.fn<typeof fetch>();
  let offline: boolean;

  beforeEach(() => {
    offline = config.offline;
    config.offline = false;
    setRateLimit('raydium-quote', 12);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    fetchRaydium.mockReset();
    vi.stubGlobal('fetch', fetchRaydium);
  });

  afterEach(() => {
    config.offline = offline;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('uses GET only, quotes both directions, and feeds the first minimum into the return quote', async () => {
    const buy = buyQuote();
    buy.routePlan = [
      { poolId: POOL, inputMint: WSOL, outputMint: USDT },
      { poolId: OTHER_POOL, inputMint: USDT, outputMint: USDC },
    ];
    fetchRaydium.mockResolvedValueOnce(response(buy));
    fetchRaydium.mockImplementationOnce(async () => {
      vi.setSystemTime(NOW + 500);
      return response(quote(USDC, WSOL, '69935', '994000', '989030'));
    });
    await expect(fetchFastRoundTripQuote(USDC)).resolves.toEqual({
      source: 'RAYDIUM_COMPUTE', checkedAt: NOW, completedAt: NOW + 500, mintAddress: USDC,
      buy: { inputMint: WSOL, outputMint: USDC, inputAmount: '1000000', outputAmount: '70287',
        minimumOutputAmount: '69935', poolIds: [POOL, OTHER_POOL] },
      sell: { inputMint: USDC, outputMint: WSOL, inputAmount: '69935', outputAmount: '994000',
        minimumOutputAmount: '989030', poolIds: [POOL] },
    });
    expect(fetchRaydium).toHaveBeenCalledTimes(2);
    const queries = fetchRaydium.mock.calls.map(([request, init]) => {
      const url = new URL(String(request));
      expect(url.origin + url.pathname).toBe('https://transaction-v1.raydium.io/compute/swap-base-in');
      expect(init?.method ?? 'GET').toBe('GET');
      expect(init?.body).toBeUndefined();
      return Object.fromEntries(url.searchParams);
    });
    expect(queries).toEqual([
      { inputMint: WSOL, outputMint: USDC, amount: '1000000', slippageBps: '50', txVersion: 'V0' },
      { inputMint: USDC, outputMint: WSOL, amount: '69935', slippageBps: '50', txVersion: 'V0' },
    ]);
  });

  it('returns no observation when either direction has no route', async () => {
    fetchRaydium.mockResolvedValueOnce(noRoute());
    await expect(fetchFastRoundTripQuote(USDC)).resolves.toBeNull();
    expect(fetchRaydium).toHaveBeenCalledTimes(1);
    fetchRaydium.mockResolvedValueOnce(response(buyQuote())).mockResolvedValueOnce(noRoute());
    await expect(fetchFastRoundTripQuote(USDC)).resolves.toBeNull();
    expect(fetchRaydium).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['wrong mint', { outputMint: USDT }],
    ['wrong amount', { inputAmount: '2000000' }],
    ['excessive atomic amount', { outputAmount: '18446744073709551616' }],
    ['minimum above the quote', { otherAmountThreshold: '70288' }],
    ['minimum inconsistent with the requested slippage', { otherAmountThreshold: '70287' }],
    ['invalid pool identity', { routePlan: [{ inputMint: WSOL, outputMint: USDC, poolId: 'not-a-pool' }] }],
    ['disconnected path', { routePlan: [{ inputMint: USDT, outputMint: USDC, poolId: POOL }] }],
    ['unexpected transaction', { transaction: 'untrusted' }],
  ])('rejects a quote containing %s before asking for the return leg', async (_reason, fields) => {
    fetchRaydium.mockResolvedValueOnce(response({ ...buyQuote(), ...fields }));
    await expect(fetchFastRoundTripQuote(USDC)).rejects.toThrow('invalid exact-input quote response');
    expect(fetchRaydium).toHaveBeenCalledTimes(1);
  });

  it('refuses expired observations and an invalid mint', async () => {
    await expect(fetchFastRoundTripQuote(WSOL)).rejects.toThrow('invalid route mint');
    await expect(fetchFastRoundTripQuote('not-a-mint')).rejects.toThrow('invalid route mint');
    expect(fetchRaydium).not.toHaveBeenCalled();
    fetchRaydium.mockImplementationOnce(async () => {
      vi.setSystemTime(NOW + FAST_ROUTE_QUOTE_MAX_AGE_MS);
      return response(buyQuote());
    });
    await expect(fetchFastRoundTripQuote(USDC)).rejects.toThrow('expired quote observation');
    expect(fetchRaydium).toHaveBeenCalledTimes(1);
  });

  it('keeps transport failure, same-host redirects, and oversized bodies distinct from missing routes', async () => {
    fetchRaydium.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(fetchFastRoundTripQuote(USDC)).rejects.toThrow('HTTP 503');
    fetchRaydium.mockResolvedValueOnce(Response.redirect('https://transaction-v1.raydium.io/other', 307));
    await expect(fetchFastRoundTripQuote(USDC)).rejects.toThrow('redirect refused');
    expect(fetchRaydium).toHaveBeenCalledTimes(2);
    fetchRaydium.mockResolvedValueOnce(new Response('x'.repeat(65_537)));
    await expect(fetchFastRoundTripQuote(USDC)).rejects.toThrow('exceeds byte limit');
  });
});
