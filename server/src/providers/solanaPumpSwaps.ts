import { fetchProvider, ProviderError, registerProvider, setRateLimit } from './http.js';
import { decodeSolanaBase58, isSolanaAddress, SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, WRAPPED_SOL_MINT } from './solanaAddress.js';

const SOURCE = 'solana_rpc_pump_swaps';
const ENDPOINT = 'https://api.mainnet-beta.solana.com/';
const SIGNATURE_LIMIT = 6;
const TRANSACTION_LIMIT = 3;
const LOOKBACK_MS = 5 * 60_000;
const MAX_TRANSACTION_VERSION = 1; // Solana SIMD-0385, activated. Parse the public jsonParsed shape for legacy, v0 and v1.
const PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const INVOKE = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[(\d+)\]$/;
const LEAVE = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) (success|failed:.*)$/;
const PROGRAM_DATA = 'Program data: ';

// Official Pump IDL, pump-fun/pump-public-docs@639b87f, idl/pump.json.
const BUY_V2 = Buffer.from([184, 23, 238, 97, 103, 197, 211, 61]);
const SELL_V2 = Buffer.from([93, 246, 130, 60, 231, 233, 64, 178]);
const TRADE_EVENT = 'bddb7fd34ee661ee';

registerProvider({
  id: SOURCE, name: 'Solana RPC (finalized Pump.fun swap sample)', sourceClass: 'onchain', markets: ['crypto-dex'],
  license: 'Solana public RPC terms and shared rate limits apply.', realtime: 'DELAYED',
  requiresCredentials: false, hosts: ['api.mainnet-beta.solana.com'],
  note: 'Bounded native SOL Pump.fun v2 swap sample. It does not establish continuous coverage or execution eligibility.',
});
setRateLimit(SOURCE, 8);

export interface PumpSwapQuery { mintAddress: string; poolAddress: string; quoteAddress: string }

export interface FinalizedPumpSwap extends PumpSwapQuery {
  eventId: string;
  signature: string;
  slot: number;
  instructionIndex: number;
  eventTimeMs: number;
  side: 'buy' | 'sell';
  participant: string;
  baseDecimals: number;
  quoteDecimals: 9;
  baseAmountAtomic: string;
  quoteAmountAtomic: string;
  commitment: 'finalized';
  tradingAuthority: false;
}

export interface FinalizedPumpSwapSample extends PumpSwapQuery {
  sampledAt: number;
  lookbackMs: number;
  signaturesSeen: number;
  transactionsChecked: number;
  status: 'OBSERVED' | 'NO_VERIFIED_SWAPS' | 'INCOMPLETE';
  swaps: FinalizedPumpSwap[];
  completeness: 'BOUNDED_SAMPLE';
  tradingAuthority: false;
}

type SignatureEntry = { signature: string; slot: number; blockTime: number | null; succeeded: boolean };
type CheckedTransaction = { swaps: FinalizedPumpSwap[]; incomplete: boolean };
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const positiveInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function resultOf(reply: unknown, id: number): unknown {
  const envelope = object(reply);
  if (envelope?.jsonrpc === '2.0' && envelope.id === id) {
    if (Object.hasOwn(envelope, 'error')) {
      const code = object(envelope.error)?.code;
      throw new ProviderError(SOURCE, typeof code === 'number' && Number.isSafeInteger(code)
        ? `finalized swap RPC error ${code}` : 'finalized swap RPC error');
    }
    if (Object.hasOwn(envelope, 'result')) return envelope.result;
  }
  throw new ProviderError(SOURCE, 'invalid finalized swap RPC response');
}

function decodeSignaturePage(value: unknown, sampledAt: number): SignatureEntry[] {
  if (!Array.isArray(value) || value.length > SIGNATURE_LIMIT) throw new ProviderError(SOURCE, 'invalid finalized signature page');
  const page: SignatureEntry[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const row = object(item);
    if (!row || typeof row.signature !== 'string' || decodeSolanaBase58(row.signature, 88)?.length !== 64 || seen.has(row.signature) ||
        !positiveInteger(row.slot) || row.slot > (page.at(-1)?.slot ?? Infinity) || row.confirmationStatus !== 'finalized' ||
        !Object.hasOwn(row, 'err') || (row.blockTime !== null && (!positiveInteger(row.blockTime) || row.blockTime > Math.floor(sampledAt / 1000)))) {
      throw new ProviderError(SOURCE, 'invalid finalized signature entry');
    }
    seen.add(row.signature);
    page.push({ signature: row.signature, slot: row.slot, blockTime: row.blockTime, succeeded: row.err === null });
  }
  return page;
}

/** Associate a log event with one successful top-level Pump invocation at the same transaction index. */
function directTradeLogs(logs: unknown, instructions: readonly unknown[]): Map<number, Buffer[]> | null {
  if (!Array.isArray(logs) || logs.length > 500) return null;
  const stack: string[] = [];
  const events = new Map<number, Buffer[]>();
  let topLevel = -1;
  for (const line of logs) {
    if (typeof line !== 'string' || line.length > 8_192 || line === 'Log truncated') return null;
    const invoke = INVOKE.exec(line);
    if (invoke) {
      if (Number(invoke[2]) !== stack.length + 1) return null;
      if (!stack.length && object(instructions[++topLevel])?.programId !== invoke[1]) return null;
      stack.push(invoke[1]);
      continue;
    }
    const leave = LEAVE.exec(line);
    if (leave) {
      if (stack.pop() !== leave[1] || leave[2] !== 'success') return null;
      continue;
    }
    if (stack.length !== 1 || stack[0] !== PUMP_PROGRAM || !line.startsWith(PROGRAM_DATA)) continue;
    const data = line.slice(PROGRAM_DATA.length);
    const bytes = Buffer.from(data, 'base64');
    if (bytes.toString('base64') !== data || bytes.subarray(0, 8).toString('hex') !== TRADE_EVENT) continue;
    const prior = events.get(topLevel) ?? [];
    prior.push(bytes);
    events.set(topLevel, prior);
  }
  return stack.length === 0 && topLevel + 1 === instructions.length ? events : null;
}

function readTradeEvent(event: Buffer, mintAddress: string, participant: string, side: FinalizedPumpSwap['side'], blockTime: number) {
  // Pinned Borsh layout. Dynamic fields are bounded before reading the explicit v2 quote amount.
  if (event.length < 382 || event.length > 2_048 || !event.subarray(8, 40).equals(decodeSolanaBase58(mintAddress, 44)!) ||
      event[56] !== (side === 'buy' ? 1 : 0) || !event.subarray(57, 89).equals(decodeSolanaBase58(participant, 44)!) ||
      event.readBigInt64LE(89) !== BigInt(blockTime)) return null;
  const nameLength = event.readUInt32LE(258);
  if (nameLength !== side.length || event.subarray(262, 262 + nameLength).toString('ascii') !== side) return null;
  const shareholdersOffset = 262 + nameLength + 33;
  const shareholders = event.readUInt32LE(shareholdersOffset);
  if (shareholders > 16) return null;
  const quote = shareholdersOffset + 4 + 34 * shareholders;
  // The pinned layout has five trailing u64 fields after quote_amount. The recorded mainnet layout appends one u64.
  if (![quote + 80, quote + 88].includes(event.length)) return null;
  const baseAmount = event.readBigUInt64LE(48);
  const quoteAmount = event.readBigUInt64LE(quote + 32);
  // Native SOL appears as the zero pubkey in Pump events, while the v2 instruction names wrapped SOL.
  if (!event.subarray(quote, quote + 32).every((byte) => byte === 0) || baseAmount === 0n || quoteAmount === 0n ||
      event.readBigUInt64LE(40) !== quoteAmount) return null;
  return { baseAmountAtomic: baseAmount.toString(), quoteAmountAtomic: quoteAmount.toString() };
}

function matchingTransfer(inner: unknown, index: number, accounts: readonly string[], side: FinalizedPumpSwap['side'], amount: string): number | null {
  if (!Array.isArray(inner)) return null;
  const groups = inner.map(object).filter((group) => group?.index === index);
  const instructions = groups[0]?.instructions;
  if (groups.length !== 1 || !Array.isArray(instructions) || instructions.length > 64) return null;
  const [source, destination, authority] = side === 'buy' ? [accounts[11], accounts[14], accounts[10]] : [accounts[14], accounts[11], accounts[13]];
  const matches = instructions.flatMap((value) => {
    const ix = object(value);
    const parsed = object(ix?.parsed);
    const info = object(parsed?.info);
    const tokenAmount = object(info?.tokenAmount);
    if (ix?.programId !== accounts[3] || parsed?.type !== 'transferChecked' || info?.mint !== accounts[1] ||
        info.source !== source || info.destination !== destination || info.authority !== authority || tokenAmount?.amount !== amount ||
        typeof tokenAmount.decimals !== 'number' || !Number.isInteger(tokenAmount.decimals) || tokenAmount.decimals < 0 || tokenAmount.decimals > 18) return [];
    return [tokenAmount.decimals];
  });
  return matches.length === 1 ? matches[0] : null;
}

function decodeTransaction(value: unknown, entry: SignatureEntry, query: PumpSwapQuery): CheckedTransaction {
  const result = object(value);
  const tx = object(result?.transaction);
  const message = object(tx?.message);
  const meta = object(result?.meta);
  const instructions = message?.instructions;
  const accountKeys = message?.accountKeys;
  if (!result || (result.version !== 'legacy' && result.version !== 0 && result.version !== MAX_TRANSACTION_VERSION) ||
      result.slot !== entry.slot || result.blockTime !== entry.blockTime || entry.blockTime === null ||
      !Array.isArray(tx?.signatures) || tx.signatures[0] !== entry.signature || meta?.err !== null ||
      !Array.isArray(instructions) || instructions.length > 64 || !Array.isArray(accountKeys) || accountKeys.length > 256) {
    throw new ProviderError(SOURCE, 'unverified finalized transaction identity');
  }
  const logs = directTradeLogs(meta.logMessages, instructions);
  if (!logs) throw new ProviderError(SOURCE, 'unverified finalized invocation trace');
  const swaps: FinalizedPumpSwap[] = [];
  let incomplete = false;
  for (const [instructionIndex, instruction] of instructions.entries()) {
    const ix = object(instruction);
    if (ix?.programId !== PUMP_PROGRAM) continue;
    const data = decodeSolanaBase58(ix.data, 40);
    const discriminant = data?.subarray(0, 8);
    const side = discriminant?.equals(BUY_V2) ? 'buy' : discriminant?.equals(SELL_V2) ? 'sell' : null;
    const accounts = ix.accounts;
    if (!side || !Array.isArray(accounts) || accounts[1] !== query.mintAddress || accounts[2] !== query.quoteAddress || accounts[10] !== query.poolAddress) continue;
    const events = logs.get(instructionIndex);
    const validData = side === 'buy' ? data?.length === 25 && data[24] <= 1 : data?.length === 24;
    if (!validData || events?.length !== 1 || accounts.length < 15 || accounts.length > 64 || !accounts.every(isSolanaAddress) ||
        (accounts[3] !== SPL_TOKEN_PROGRAM_ID && accounts[3] !== TOKEN_2022_PROGRAM_ID) || accounts[11] === accounts[14]) {
      incomplete = true;
      continue;
    }
    const participant = accounts[13];
    if (!accountKeys.some((key) => { const signer = object(key); return signer?.pubkey === participant && signer.signer === true; })) {
      incomplete = true;
      continue;
    }
    const amounts = readTradeEvent(events[0], query.mintAddress, participant, side, entry.blockTime);
    const baseDecimals = amounts ? matchingTransfer(meta.innerInstructions, instructionIndex, accounts, side, amounts.baseAmountAtomic) : null;
    if (!amounts || baseDecimals === null) { incomplete = true; continue; }
    swaps.push({
      ...query, ...amounts, eventId: `${entry.signature}:${instructionIndex}`, signature: entry.signature,
      slot: entry.slot, instructionIndex, eventTimeMs: entry.blockTime * 1000, side, participant, baseDecimals,
      quoteDecimals: 9, commitment: 'finalized', tradingAuthority: false,
    });
  }
  return { swaps, incomplete };
}

/** Sample only recent finalized signatures mentioning the exact requested Pump bonding curve. */
export async function fetchFinalizedPumpSwapSample(query: PumpSwapQuery): Promise<FinalizedPumpSwapSample> {
  const { mintAddress, poolAddress, quoteAddress } = query;
  if (!isSolanaAddress(mintAddress) || !isSolanaAddress(poolAddress) || quoteAddress !== WRAPPED_SOL_MINT ||
      new Set([mintAddress, poolAddress, quoteAddress]).size !== 3) throw new ProviderError(SOURCE, 'unsupported Pump swap instrument');
  const binding = { mintAddress, poolAddress, quoteAddress };
  const sampledAt = Date.now();
  const page: SignatureEntry[] = await fetchProvider(SOURCE, ENDPOINT, { timeoutMs: 3_000, jsonRpc: {
    request: { jsonrpc: '2.0', id: 1, method: 'getSignaturesForAddress', params: [poolAddress, { commitment: 'finalized', limit: SIGNATURE_LIMIT }] },
    maxResponseBytes: 16_384,
    decode: (reply) => decodeSignaturePage(resultOf(reply, 1), sampledAt),
  } });
  const selected = page.filter((entry) => entry.succeeded && entry.blockTime !== null &&
    entry.blockTime * 1000 >= sampledAt - LOOKBACK_MS).slice(0, TRANSACTION_LIMIT);
  const replies = await Promise.allSettled(selected.map(async (entry, index): Promise<CheckedTransaction> => {
    const id = index + 2;
    return fetchProvider(SOURCE, ENDPOINT, { timeoutMs: 3_000, jsonRpc: {
      request: { jsonrpc: '2.0', id, method: 'getTransaction',
        params: [entry.signature, { commitment: 'finalized', encoding: 'jsonParsed', maxSupportedTransactionVersion: MAX_TRANSACTION_VERSION }] },
      maxResponseBytes: 262_144,
      decode: (reply) => decodeTransaction(resultOf(reply, id), entry, binding),
    } });
  }));
  const checked = replies.flatMap((reply) => reply.status === 'fulfilled' ? [reply.value] : []);
  const swaps = checked.flatMap((reply) => reply.swaps);
  const transactionsChecked = checked.length;
  const status = transactionsChecked !== selected.length || checked.some((reply) => reply.incomplete) || page.some((entry) => entry.succeeded && entry.blockTime === null)
    ? 'INCOMPLETE' : swaps.length ? 'OBSERVED' : 'NO_VERIFIED_SWAPS';
  return { ...binding, sampledAt, lookbackMs: LOOKBACK_MS, signaturesSeen: page.length, transactionsChecked, status, swaps,
    completeness: 'BOUNDED_SAMPLE', tradingAuthority: false };
}
