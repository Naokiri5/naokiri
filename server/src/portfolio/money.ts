/**
 * Exact USDT cash units for the paper ledger.
 *
 * One unit is 1e-8 USDT (USDT_SCALE = 8). Amounts are converted from the shortest round-trip decimal text of the JS
 * number with BigInt arithmetic, never by `amount * 1e8`, and rounded half-to-even at the 8th decimal on write.
 * Units are stored and summed as SQLite INTEGERs. A unit value must be a safe JS integer, which bounds a single value
 * (and every SUM) to about 90 million USDT; larger values throw, so the ledger fails closed instead of losing precision.
 * Ties are decided on that shortest text, not on the exact binary value: 1.000000005 is a tie (rounds to even) even
 * though the double nearest to it is slightly above or below. This matches what a person reads and writes.
 * The legacy REAL `amount` column is kept as written for audit history and is cross-checked against units by reconcile.
 */
export const USDT_SCALE = 8;
const UNITS_PER_USDT = 10 ** USDT_SCALE;
/** The one named float tolerance for money comparisons (1e-6 USDT = 100 units). */
export const MONEY_TOLERANCE = 1e-6;
export const MONEY_TOLERANCE_UNITS = 100;

/** Exact decimal digits and scale of a finite number's shortest round-trip text (plain or exponent notation). */
function decimalParts(value: number): { negative: boolean; digits: bigint; scale: number } {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (!match) throw new Error(`MONEY_INVALID_AMOUNT: ${String(value)}`);
  const [, sign, int, frac = '', exp = '0'] = match;
  const scale = frac.length - Number(exp);
  const digits = BigInt(int + frac);
  return scale >= 0 ? { negative: sign === '-', digits, scale } : { negative: sign === '-', digits: digits * 10n ** BigInt(-scale), scale: 0 };
}

/** Round-half-to-even integer units of 1e-8 USDT. Throws on non-finite input or a value beyond the safe integer range. */
export function toUnits(amount: number): number {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) throw new Error(`MONEY_INVALID_AMOUNT: ${String(amount)}`);
  const { negative, digits, scale } = decimalParts(amount);
  let units: bigint;
  if (scale <= USDT_SCALE) units = digits * 10n ** BigInt(USDT_SCALE - scale);
  else {
    const div = 10n ** BigInt(scale - USDT_SCALE);
    const q = digits / div; const r = digits % div; const twice = r * 2n;
    units = twice > div || (twice === div && q % 2n === 1n) ? q + 1n : q;
  }
  if (units > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`MONEY_OUT_OF_RANGE: ${String(amount)}`);
  const n = Number(units);
  return negative && n !== 0 ? -n : n;
}

/** An owner cap may be more precise than one cash unit; never round it upward. */
export function floorPositiveCashUnits(amount: number): number {
  if (!Number.isFinite(amount) || amount < 0) throw new Error('MONEY_INVALID_CEILING');
  const { digits, scale } = decimalParts(amount);
  const units = scale <= USDT_SCALE ? digits * 10n ** BigInt(USDT_SCALE - scale)
    : digits / 10n ** BigInt(scale - USDT_SCALE);
  return checkedUnits(units);
}

/** Exact decimal representation of the stored, round-trip JS quantity, not a floating-point multiplication. */
export function quantityAtoms(quantity: number): bigint {
  if (!Number.isFinite(quantity) || quantity < 0) throw new Error('INVALID_POSITION_QUANTITY');
  const { digits, scale } = decimalParts(quantity);
  if (scale > 18) throw new Error('UNSUPPORTED_POSITION_PRECISION');
  return digits * 10n ** BigInt(18 - scale);
}

/** Round a non-negative rational to a cash unit, half-even, for cumulative cost basis allocation. */
export function roundedUnitRatio(numerator: bigint, denominator: bigint): bigint {
  if (numerator < 0n || denominator <= 0n) throw new Error('INVALID_COST_RATIO');
  const units = numerator / denominator, twice = 2n * (numerator % denominator);
  return twice > denominator || (twice === denominator && units % 2n !== 0n) ? units + 1n : units;
}

/** Convert units back to a USDT number (nearest double of the exact decimal). */
export function fromUnits(units: number): number {
  if (!Number.isSafeInteger(units)) throw new Error(`MONEY_INVALID_UNITS: ${String(units)}`);
  const negative = units < 0;
  const text = String(Math.abs(units)).padStart(USDT_SCALE + 1, '0');
  const value = Number(`${text.slice(0, -USDT_SCALE)}.${text.slice(-USDT_SCALE)}`);
  return negative ? -value : value;
}

/** Validate a value read from the database as a safe integer of units (bigint accepted when in range). */
export function checkedUnits(v: unknown): number {
  if (typeof v === 'bigint') {
    if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < -BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`MONEY_OUT_OF_RANGE: ${v}`);
    return Number(v);
  }
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw new Error(`MONEY_INVALID_UNITS: ${String(v)}`);
  return v;
}

export { UNITS_PER_USDT };

/**
 * Future shared PostgreSQL NUMERIC(38,18) boundary. This does not change the
 * incumbent 8-decimal cash ledger or reinterpret its historical REAL amounts.
 * External decimal strings are validated before the database can round them.
 */
export const DECIMAL_SCALE = 18;
const DECIMAL_FACTOR = 10n ** BigInt(DECIMAL_SCALE);
const DECIMAL_LIMIT = 10n ** 38n - 1n;

function checkDecimal(value: bigint): bigint {
  if (typeof value !== 'bigint' || value > DECIMAL_LIMIT || value < -DECIMAL_LIMIT)
    throw new Error('DECIMAL_OUT_OF_RANGE');
  return value;
}

export function parseDecimal(raw: string): bigint {
  if (typeof raw !== 'string' || raw.length > 40) throw new Error('DECIMAL_INVALID');
  const match = /^(-?)(\d{1,20})(?:\.(\d{1,18}))?$/.exec(raw);
  if (!match) throw new Error('DECIMAL_INVALID');
  const [, sign, whole, fractional = ''] = match;
  const value = BigInt(whole) * DECIMAL_FACTOR + BigInt(fractional.padEnd(DECIMAL_SCALE, '0'));
  return checkDecimal(sign === '-' ? -value : value);
}

export function formatDecimal(scaled: bigint): string {
  checkDecimal(scaled);
  const abs = scaled < 0n ? -scaled : scaled;
  const fractional = String(abs % DECIMAL_FACTOR).padStart(DECIMAL_SCALE, '0').replace(/0+$/, '');
  return (scaled < 0n ? '-' : '') + String(abs / DECIMAL_FACTOR) + (fractional ? '.' + fractional : '');
}

export type DecimalRounding = 'floor' | 'ceiling' | 'toward-zero' | 'half-even';

/** Explicit rounding: a future capital reservation can use ceiling, a payout floor. No implicit truncation. */
export function mulDecimal(a: bigint, b: bigint, rounding: DecimalRounding): bigint {
  checkDecimal(a); checkDecimal(b);
  if (!['floor', 'ceiling', 'toward-zero', 'half-even'].includes(rounding)) throw new Error('DECIMAL_ROUNDING_REQUIRED');
  const product = a * b;
  const q = product / DECIMAL_FACTOR;
  const r = product % DECIMAL_FACTOR;
  if (!r) return checkDecimal(q);
  const sign = product < 0n ? -1n : 1n;
  if (rounding === 'floor' && sign === -1n || rounding === 'ceiling' && sign === 1n)
    return checkDecimal(q + sign);
  if (rounding === 'half-even') {
    const twice = (r < 0n ? -r : r) * 2n;
    if (twice > DECIMAL_FACTOR || twice === DECIMAL_FACTOR && q % 2n !== 0n)
      return checkDecimal(q + sign);
  }
  return checkDecimal(q);
}

/** Lossless scale bridge for existing authoritative 8-decimal integer values, not rounded REAL data. */
export function ledgerUnitsToDecimal(units: bigint): bigint {
  if (typeof units !== 'bigint') throw new Error('DECIMAL_INVALID_LEDGER_UNITS');
  return checkDecimal(units * 10n ** BigInt(DECIMAL_SCALE - USDT_SCALE));
}

/** Identical aggregate for both stores; the PostgreSQL driver must normalize integer strings before validation. */
export const LEDGER_BALANCE_PROJECTION = `COALESCE(SUM(amount_units),0) s,
  COUNT(*)-COUNT(amount_units) missing,
  COALESCE(SUM(CASE WHEN amount_units IS NOT NULL AND ABS(amount*100000000 - amount_units) > 1 + ABS(amount)*0.0000001 THEN 1 ELSE 0 END),0) diverged`;
