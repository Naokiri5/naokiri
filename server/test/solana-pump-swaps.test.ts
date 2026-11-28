import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { setRateLimit } from '../src/providers/http.js';
import { WRAPPED_SOL_MINT } from '../src/providers/solanaAddress.js';
import { fetchFinalizedPumpSwapSample } from '../src/providers/solanaPumpSwaps.js';

const { transaction } = JSON.parse(readFileSync(new URL('./fixtures/solana-pump-v2-swap.json', import.meta.url), 'utf8'));
const query = { mintAddress: 'GS6Ab6FQbmv8cthkYXJRsazhy2wXMVzymmiQrcc2pump',
  poolAddress: 'FFwbZjm6EsMmTTy2SBCrf7YCpjqhyU1DKyKAsz4992ru', quoteAddress: WRAPPED_SOL_MINT };
const sender = '8sd7SVuBC3fhNHWqhyPrLLscRPhbtYMRq1Co1PaykRki';
const signature = '4QpJctmGfW3hmrkc9395Eof3vNuMfZST2SooBMgnDE5Jcpygc2rqrKdB9HZBR4dGFQWDXymBUZjJZ5q3mAPCH2fN';
const stamp = 1795110149;
const slot = 471423368;
const pageEntry = { signature, slot, blockTime: stamp, err: null, confirmationStatus: 'finalized' };
const rpc = vi.fn<typeof fetch>();
let offline: boolean;

function respond(result: unknown, id: number) {
  rpc.mockResolvedValueOnce(Response.json({ jsonrpc: '2.0', id, result }));
}

beforeEach(() => {
  offline = config.offline;
  config.offline = false;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(stamp * 1000 + 60_000);
  rpc.mockReset();
  vi.stubGlobal('fetch', rpc);
  setRateLimit('solana_rpc_pump_swaps', 8);
});

afterEach(() => {
  config.offline = offline;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('bounded finalized Pump.fun transaction evidence', () => {
  it('reads exact atomic swap amounts from a recorded native SOL BuyV2', async () => {
    respond([pageEntry], 1);
    respond(transaction, 2);
    expect(await fetchFinalizedPumpSwapSample(query)).toEqual({
      ...query, sampledAt: stamp * 1000 + 60_000, lookbackMs: 5 * 60_000, signaturesSeen: 1, transactionsChecked: 1,
      status: 'OBSERVED', completeness: 'BOUNDED_SAMPLE', tradingAuthority: false,
      swaps: [{ ...query, eventId: signature + ':4', signature, slot, instructionIndex: 4,
        eventTimeMs: stamp * 1000, side: 'buy', participant: sender, baseDecimals: 6, quoteDecimals: 9,
        baseAmountAtomic: '10493887485100', quoteAmountAtomic: '296296295', commitment: 'finalized', tradingAuthority: false }],
    });
    expect(rpc.mock.calls.map(([url, init]) => ({ url, method: init?.method, request: JSON.parse(String(init?.body)) }))).toEqual([
      { url: 'https://api.mainnet-beta.solana.com/', method: 'POST', request: { jsonrpc: '2.0', id: 1,
        method: 'getSignaturesForAddress', params: [query.poolAddress, { commitment: 'finalized', limit: 6 }] } },
      { url: 'https://api.mainnet-beta.solana.com/', method: 'POST', request: { jsonrpc: '2.0', id: 2,
        method: 'getTransaction', params: [signature, { commitment: 'finalized', encoding: 'jsonParsed', maxSupportedTransactionVersion: 1 }] } },
    ]);
  });

  it('reads the same validated payload in a parsed version-one transaction', async () => {
    respond([pageEntry], 1);
    respond({ ...transaction, version: 1 }, 2);
    expect(await fetchFinalizedPumpSwapSample(query)).toMatchObject({ status: 'OBSERVED', swaps: [{ signature }] });
  });

  it('never uses a fresh request time to make an older swap recent', async () => {
    vi.setSystemTime(stamp * 1000 + 5 * 60_000 + 1);
    respond([pageEntry], 1);
    expect(await fetchFinalizedPumpSwapSample(query)).toMatchObject({ sampledAt: Date.now(), lookbackMs: 5 * 60_000,
      status: 'NO_VERIFIED_SWAPS', signaturesSeen: 1, transactionsChecked: 0, swaps: [] });
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it.each([['unsupported quote', { quoteAddress: '11111111111111111111111111111111' }],
    ['invalid pool', { poolAddress: 'xxx' }], ['matching mint and pool', { poolAddress: query.mintAddress }]])(
    'rejects an %s request before reaching RPC', async (_name, patch) => {
      await expect(fetchFinalizedPumpSwapSample({ ...query, ...patch })).rejects.toThrow('unsupported Pump swap instrument');
      expect(rpc).not.toHaveBeenCalled();
    });

  it.each([['duplicates', [pageEntry, pageEntry]], ['unfinalized', [{ ...pageEntry, confirmationStatus: 'confirmed' }]],
    ['future time', [{ ...pageEntry, blockTime: stamp + 61 }]], ['oversized page', Array(7).fill(pageEntry)]])(
    'rejects %s signature metadata before requesting transactions', async (_name, entries) => {
      respond(entries, 1);
      await expect(fetchFinalizedPumpSwapSample(query)).rejects.toThrow('invalid finalized signature');
      expect(rpc).toHaveBeenCalledTimes(1);
    });

  it.each([['slot', { slot: slot + 1 }], ['timestamp', { blockTime: stamp + 1 }], ['version', { version: 2 }],
    ['signature', { transaction: { ...transaction.transaction, signatures: ['1111111111111111111111111111111111111111111111111111111111111112'] } }],
    ['failed transaction', { meta: { ...transaction.meta, err: { InstructionError: [4, 'Custom'] } } }]])(
    'does not accept a mismatched %s in the transaction response', async (_name, patch) => {
      respond([pageEntry], 1);
      respond({ ...transaction, ...patch }, 2);
      expect(await fetchFinalizedPumpSwapSample(query)).toMatchObject({ status: 'INCOMPLETE', transactionsChecked: 0, swaps: [] });
    });

  it('does not accept a matching-looking event emitted by a nested program', async () => {
    const suspect = structuredClone(transaction);
    const logs: string[] = suspect.meta.logMessages;
    const eventIndex = logs.findIndex((line) => line.startsWith('Program data: vdt/007mYe'));
    const decoderIndex = logs.indexOf('Program log: Instruction: BuyV2');
    const nested = logs.findIndex((line, index) => index > decoderIndex && line.includes(' invoke [2]'));
    expect(nested).toBeLessThan(eventIndex);
    const [event] = logs.splice(eventIndex, 1);
    logs.splice(nested + 1, 0, event);
    respond([pageEntry], 1);
    respond(suspect, 2);
    expect(await fetchFinalizedPumpSwapSample(query)).toMatchObject({ status: 'INCOMPLETE', transactionsChecked: 1, swaps: [] });
  });

  it.each([['pool', 10, sender], ['mint', 1, sender], ['quote', 2, sender]])(
    'rejects approximate %s binding through the actual instruction', async (_name, index, address) => {
      const suspect = structuredClone(transaction);
      suspect.transaction.message.instructions[4].accounts[index as number] = address;
      respond([pageEntry], 1);
      respond(suspect, 2);
      expect(await fetchFinalizedPumpSwapSample(query)).toMatchObject({ status: 'NO_VERIFIED_SWAPS', swaps: [] });
    });

  it('refuses a logged size that disagrees with the checked token transfer', async () => {
    const suspect = structuredClone(transaction);
    suspect.meta.innerInstructions[0].instructions[0].parsed.info.tokenAmount.amount = '10493887485101';
    respond([pageEntry], 1);
    respond(suspect, 2);
    expect(await fetchFinalizedPumpSwapSample(query)).toMatchObject({ status: 'INCOMPLETE', transactionsChecked: 1, swaps: [] });
  });

  it('bounds transaction reads and distinguishes missing responses from an empty verified sample', async () => {
    const six = Array.from({ length: 6 }, (_, index) => ({ ...pageEntry, slot: slot - index,
      signature: index === 0 ? signature : '1'.repeat(63) + String(index + 1) }));
    const unverified = structuredClone(transaction);
    unverified.slot = six[1].slot;
    unverified.transaction.signatures[0] = six[1].signature;
    unverified.meta.innerInstructions[0].instructions[0].parsed.info.tokenAmount.amount = '10493887485101';
    respond(six, 1);
    respond(transaction, 2);
    respond(unverified, 3);
    respond(null, 4);
    expect(await fetchFinalizedPumpSwapSample(query)).toMatchObject({ status: 'INCOMPLETE', signaturesSeen: 6,
      transactionsChecked: 2, swaps: [{ signature }] });
    expect(rpc).toHaveBeenCalledTimes(4);
  });
});
