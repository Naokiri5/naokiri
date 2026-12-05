/**
 * RFC 4648 base32 and RFC 4226/6238 TOTP primitives (HMAC-SHA1, 30-second steps, 6 digits).
 * Pure node:crypto with no storage, so both the SQLite owner step-up (totp.ts) and the Postgres
 * identity gateway (postgresPrivyMfa.ts) share one implementation.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const STEP_SECONDS = 30;
export const DIGITS = 6;
const WINDOW = 1; // accept the previous and next step too (clock drift)

// ---- RFC 4648 base32 (authenticator apps expect it) -------------------------------------------------------------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Encode(buf: Buffer): string {
  let bits = 0; let value = 0; let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/=+$/, '').replace(/\s/g, '');
  let bits = 0; let value = 0; const out: number[] = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch); if (i < 0) throw new Error('invalid base32');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

// ---- RFC 4226 / 6238 ----------------------------------------------------------------------------------------------
export function hotp(secret: Buffer, counter: number, digits = DIGITS): string {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', secret).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  return String((h.readUInt32BE(off) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
}
export const counterAt = (nowMs: number) => Math.floor(nowMs / 1000 / STEP_SECONDS);
export const totpAt = (secret: Buffer, nowMs: number, digits = DIGITS) => hotp(secret, counterAt(nowMs), digits);
/** The matching step counter within ±WINDOW, or null. Constant-time comparison per candidate. */
export function matchCounter(secret: Buffer, code: string, nowMs: number): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const given = Buffer.from(code); const c0 = counterAt(nowMs); let hit: number | null = null;
  for (let d = -WINDOW; d <= WINDOW; d++) if (timingSafeEqual(Buffer.from(hotp(secret, c0 + d)), given)) hit = c0 + d;
  return hit;
}

/** The otpauth:// URI that authenticator apps scan. */
export const otpauthUri = (secret: string) =>
  `otpauth://totp/MIA:owner?secret=${secret}&issuer=MIA&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;
