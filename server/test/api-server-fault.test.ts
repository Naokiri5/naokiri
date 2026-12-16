// The API error handler must never echo database or network driver messages to the browser.
import { describe, expect, it } from 'vitest';
import { isServerFault } from '../src/api/routes.js';

describe('isServerFault', () => {
  it('treats PostgreSQL driver errors and socket failures as server faults', () => {
    expect(isServerFault(Object.assign(new Error('duplicate key value violates unique constraint "orders_pkey"'), { code: '23505', severity: 'ERROR' }))).toBe(true);
    expect(isServerFault(Object.assign(new Error('could not serialize access'), { code: '40001', severity: 'ERROR' }))).toBe(true);
    expect(isServerFault(Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), { code: 'ECONNREFUSED' }))).toBe(true);
    expect(isServerFault(Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }))).toBe(true);
    expect(isServerFault(Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' }))).toBe(true);
  });
  it('leaves domain refusals as client errors', () => {
    expect(isServerFault(new Error('PENDING_ENTRY_ORDER_EXISTS'))).toBe(false);
    // A five-letter domain code without a driver severity is not a SQLSTATE.
    expect(isServerFault(Object.assign(new Error('stale'), { code: 'STALE' }))).toBe(false);
  });
});
