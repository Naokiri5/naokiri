const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_SHAPE = /^[1-9A-HJ-NP-Za-km-z]+$/;

function parseBase58(value: unknown, maxChars: number) {
  if (typeof value !== 'string' || value.length > maxChars || !BASE58_SHAPE.test(value)) return null;
  let decoded = 0n;
  for (const char of value) decoded = decoded * 58n + BigInt(BASE58.indexOf(char));
  let leadingZeros = 0;
  while (value[leadingZeros] === '1') leadingZeros++;
  return { decoded, leadingZeros };
}

export function decodeSolanaBase58(value: unknown, maxChars: number): Buffer | null {
  const parsed = parseBase58(value, maxChars);
  if (!parsed) return null;
  const bytes: number[] = [];
  for (let n = parsed.decoded; n > 0n; n >>= 8n) bytes.push(Number(n & 255n));
  return Buffer.concat([Buffer.alloc(parsed.leadingZeros), Buffer.from(bytes.reverse())]);
}

/** A Solana address is a case-sensitive base58 encoding of exactly 32 bytes. */
export function isSolanaAddress(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 32) return false;
  const parsed = parseBase58(value, 44);
  if (!parsed) return false;
  let bytes = parsed.leadingZeros;
  for (let n = parsed.decoded; n > 0n; n >>= 8n) bytes++;
  return bytes === 32;
}

// Canonical Solana quotes from the watchlist in Omega PR #46. Ticker text cannot establish quote identity.
export const WRAPPED_SOL_MINT = 'So11111111111111111111111111111111111111112';
export const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const knownQuotes = new Set([
  WRAPPED_SOL_MINT,
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
]);
export const isKnownSolanaQuote = (mint: string | undefined) => mint !== undefined && knownQuotes.has(mint);

/** Atomic Solana token units and lamports are unsigned 64-bit integers. Reject imprecise numbers. */
export const SOLANA_MAX_U64 = 18_446_744_073_709_551_615n;
export function isSolanaAtomicAmount(value: unknown, allowZero = false): value is string {
  return typeof value === 'string' && (allowZero ? /^(0|[1-9][0-9]{0,19})$/ : /^[1-9][0-9]{0,19}$/).test(value)
    && BigInt(value) <= SOLANA_MAX_U64;
}
