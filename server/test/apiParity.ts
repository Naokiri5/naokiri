// G3 (docs/brainos/API_POSTGRES_PLAN.md): helpers for comparing an API route's answer on SQLite and on PostgreSQL.
// A route joins the comparison when it moves (api/routeGroups.ts POSTGRES_READY_ROUTES).
import type { FastifyInstance } from 'fastify';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const TIME_KEY = /(^|_)(at|ts|time)$|At$|Ts$|^(age|ageMs|ageSec|now|generatedAt)$/;

/** The answer with wall-clock values masked: ISO timestamps, and numbers under time-like keys. Everything else is kept. */
export function normalizeApiAnswer(value: unknown, key = ''): unknown {
  if (typeof value === 'string') return ISO.test(value) ? '<time>' : value.replace(/\d+(\.\d+)?s old/g, '<age> old');
  if (typeof value === 'number') return TIME_KEY.test(key) ? '<time>' : value;
  if (Array.isArray(value)) return value.map(v => normalizeApiAnswer(v));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeApiAnswer(v, k)]));
  return value;
}

/** One GET answer from each app, normalized, for an exact comparison. */
export async function compareGet(sqlite: FastifyInstance, postgres: FastifyInstance, url: string, headers: Record<string, string> = {}) {
  const [a, b] = await Promise.all([sqlite.inject({ method: 'GET', url, headers }), postgres.inject({ method: 'GET', url, headers })]);
  return {
    sqlite: { status: a.statusCode, body: normalizeApiAnswer(a.json()) },
    postgres: { status: b.statusCode, body: normalizeApiAnswer(b.json()) },
  };
}
