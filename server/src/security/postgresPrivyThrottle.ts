import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { authFailurePolicy as policy, RateLimitError } from '../core/ratelimit.js';
import { sha256 } from '../core/util.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresClock } from '../ops/postgresRehearsalSession.js';
import { AuthError } from './authSession.js';

/** Independent failure budgets: guessing authenticator codes must never exhaust the sign-in budget. */
export type ThrottleLane = { key: string; scope: string; label: string };
export const SIGN_IN_LANE: ThrottleLane = { key: 'privy_auth_throttle_v1', scope: 'privy-auth-attempt/v1', label: 'sign-in' };
export const MFA_LANE: ThrottleLane = { key: 'privy_mfa_throttle_v1', scope: 'privy-mfa-attempt/v1', label: 'authenticator' };
const RESERVATION_MS = 15_000;
const ADMISSION_WINDOW_MS = 60_000;
const clientKey = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.int().nonnegative();
const clientFailure = z.strictObject({ count: z.int().positive(), until: timestamp });
const reservation = z.strictObject({ id: z.uuid(), client: clientKey, expiresAt: timestamp });
const throttleState = z.strictObject({
  admissions: z.array(timestamp).max(policy.global),
  failures: z.array(timestamp).max(policy.global),
  pending: z.array(reservation).max(policy.global),
  clients: z.record(clientKey, clientFailure),
});
type State = z.infer<typeof throttleState>;
const EMPTY = JSON.stringify({ admissions: [], failures: [], pending: [], clients: {} });

function recordFailure(state: State, client: string, at: number) {
  const previous = state.clients[client];
  if (!previous && Object.keys(state.clients).length >= policy.maxClients)
    delete state.clients[Object.keys(state.clients)[0]];
  const count = (previous?.count ?? 0) + 1;
  const lock = policy.clientLockMs(count);
  state.clients[client] = { count, until: lock ? Math.max(previous?.until ?? 0, at + lock) : 0 };
  state.failures.push(at);
}

async function lockState(query: PgQuery, lane: ThrottleLane) {
  await query("SET LOCAL lock_timeout = '5s'");
  await query("SET LOCAL statement_timeout = '10s'");
  await query('INSERT INTO settings(key,value,updated_at) VALUES($1,$2,0) ON CONFLICT(key) DO NOTHING', [lane.key, EMPTY]);
  const row = (await query('SELECT value FROM settings WHERE key=$1 FOR UPDATE', [lane.key]))[0];
  let state: State;
  try {
    if (typeof row?.value !== 'string' || row.value.length > 2_000_000) throw new Error('AUTH_THROTTLE_STATE_INVALID');
    state = throttleState.parse(JSON.parse(row.value));
    if (state.failures.length + state.pending.length > policy.global || Object.keys(state.clients).length > policy.maxClients)
      throw new Error('AUTH_THROTTLE_STATE_UNBOUNDED');
  } catch {
    throw new AuthError(`MIA could not verify the ${lane.label} rate limit.`, 503);
  }
  const now = await postgresClock(query);
  for (const attempt of state.pending) {
    // A disconnected or stalled invocation still consumes its reservation as a failed attempt.
    if (attempt.expiresAt <= now) recordFailure(state, attempt.client, attempt.expiresAt);
  }
  state.pending = state.pending.filter(attempt => attempt.expiresAt > now);
  state.failures = state.failures.filter(at => now - at < policy.globalWindowMs);
  state.admissions = state.admissions.filter(at => now - at < ADMISSION_WINDOW_MS);
  return { state, now };
}

async function save(query: PgQuery, state: State, now: number, lane: ThrottleLane) {
  await query('UPDATE settings SET value=$1, updated_at=$2 WHERE key=$3', [JSON.stringify(state), now, lane.key]);
}

const limited = (now: number, resumeAt: number, lane: ThrottleLane) =>
  new RateLimitError(`Too many MIA ${lane.label} attempts. Try again shortly.`, Math.max(1, Math.ceil((resumeAt - now) / 1000)));

/** Reserve budget before contacting Privy. The caller supplies a trusted server-derived client identifier. */
export async function reservePrivyAttempt(query: PgQuery, client: string, lane = SIGN_IN_LANE): Promise<string> {
  if (typeof client !== 'string' || !client || client.length > 256)
    throw new AuthError('MIA could not identify the sign-in client.', 503);
  const scope = sha256(`${lane.scope}:${client}`);
  const { state, now } = await lockState(query, lane);
  const record = state.clients[scope];
  if (record && record.until > now) throw limited(now, record.until, lane);
  const pending = state.pending.filter(attempt => attempt.client === scope);
  if (pending.length >= Math.max(1, policy.perClient - (record?.count ?? 0)))
    throw limited(now, Math.min(...pending.map(attempt => attempt.expiresAt)), lane);
  if (state.failures.length + state.pending.length >= policy.global) {
    const availableAt = Math.min(...state.failures.map(at => at + policy.globalWindowMs),
      ...state.pending.map(attempt => attempt.expiresAt));
    throw limited(now, availableAt, lane);
  }
  // Provider and database outages must still consume a bounded dependency-call budget.
  if (state.admissions.length >= policy.global)
    throw limited(now, Math.min(...state.admissions) + ADMISSION_WINDOW_MS, lane);
  const id = randomUUID();
  state.admissions.push(now);
  state.pending.push({ id, client: scope, expiresAt: now + RESERVATION_MS });
  await save(query, state, now, lane);
  return id;
}

/** Call acceptance inside the session transaction so aborts leave the original reservation intact. */
export async function settlePrivyAttempt(query: PgQuery, id: string, outcome: 'accepted' | 'rejected' | 'unavailable',
  lane = SIGN_IN_LANE) {
  const { state, now } = await lockState(query, lane);
  const attempt = state.pending.find(entry => entry.id === id);
  if (!attempt && outcome === 'accepted') throw new AuthError('The MIA sign-in attempt expired. Try again.', 503);
  if (attempt) {
    state.pending = state.pending.filter(entry => entry.id !== id);
    if (outcome === 'rejected') recordFailure(state, attempt.client, now);
    if (outcome === 'accepted') delete state.clients[attempt.client];
  }
  await save(query, state, now, lane);
  return attempt?.expiresAt ?? null;
}
