import { sha256 } from './util.js';

export const MAX_CANONICAL_JSON_DEPTH = 32;

/**
 * Canonical JSON cannot quietly serialize unsupported objects (e.g. Date or Map)
 * to {} or a sparse array to []. Such collisions would make replay hashes lie.
 * The general-purpose receipt helper still omits undefined object properties, as
 * JSON.stringify does. Event payloads themselves must already be JSON data.
 */
function encodeCanonicalJson(value: unknown, strictFields: boolean): string {
  const ancestors = new Set<object>();
  function encode(v: unknown, depth: number): string {
    if (depth > MAX_CANONICAL_JSON_DEPTH) throw new Error('payload too deep');
    if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new Error('non-finite number in payload');
      return JSON.stringify(v);
    }
    if (v === undefined) throw new Error('undefined in payload');
    if (typeof v !== 'object') throw new Error('unsupported JSON value in payload');
    if (ancestors.has(v)) throw new Error('cyclic payload');
    if (Object.getOwnPropertySymbols(v).length) throw new Error('symbol keys in payload');
    ancestors.add(v);
    try {
      if (Array.isArray(v)) {
        if (Object.getPrototypeOf(v) !== Array.prototype) throw new Error('non-plain array in payload');
        if (Object.getOwnPropertyNames(v).length !== v.length + 1 || Object.keys(v).length !== v.length)
          throw new Error('sparse, hidden or extended array in payload');
        const values: string[] = [];
        for (let i = 0; i < v.length; i++) {
          const field = Object.getOwnPropertyDescriptor(v, String(i));
          if (!field || !('value' in field)) throw new Error('sparse or accessor array in payload');
          values.push(encode(field.value, depth + 1));
        }
        return `[${values.join(',')}]`;
      }
      const prototype: unknown = Object.getPrototypeOf(v);
      if (prototype !== null && prototype !== Object.prototype) throw new Error('non-plain object in payload');
      const fields: string[] = [];
      for (const key of Object.getOwnPropertyNames(v).sort()) {
        const field = Object.getOwnPropertyDescriptor(v, key)!;
        if (!field.enumerable) throw new Error('hidden property in payload');
        if (!('value' in field)) throw new Error('accessor property in payload');
        if (field.value === undefined && !strictFields) continue;
        fields.push(`${JSON.stringify(key)}:${encode(field.value, depth + 1)}`);
      }
      return `{${fields.join(',')}}`;
    } finally {
      ancestors.delete(v);
    }
  }
  return encode(value, 0);
}
/** Sort object keys recursively; preserve the historical hashes of JSON records. */
export const canonicalJson = (v: unknown): string => encodeCanonicalJson(v, false);
/** Require an already JSON-compatible value without omitted fields. */
export const strictCanonicalJson = (value: unknown): string => encodeCanonicalJson(value, true);
export const payloadHash = (payload: unknown) => sha256(canonicalJson(payload));
