/**
 * Vercel fail-closed API gate (ADR-INFRA-001, Operation One).
 *
 * The canonical `miaai` project may build and serve the static MIA interface, but the BrainOS backend
 * is not certified for bounded serverless execution: server/src/config.ts refuses to start under Vercel
 * until shared transactional storage, durable scheduling, independent position protection and replayable
 * events are qualified. Every /api request is therefore answered here with an explicit 503 instead of a
 * crashed function or a silently missing backend.
 *
 * This module must stay self-contained: it must not import server/src (that would trigger the refusal
 * guard), read secrets, touch storage, or call any market, wallet or execution provider. It grants no
 * authority: PAPER remains the default, LIVE remains locked.
 */

export const RUNTIME_GATE_STATUS = 503;

/** Body returned for every API method and path. Contains no secrets and no request echo. */
export function runtimeGateBody(env = process.env) {
  const commit = typeof env.VERCEL_GIT_COMMIT_SHA === 'string' && /^[0-9a-f]{40}$/i.test(env.VERCEL_GIT_COMMIT_SHA)
    ? env.VERCEL_GIT_COMMIT_SHA
    : null;
  return {
    ok: false,
    status: 'runtime_not_certified',
    // `error` is the field the MIA client displays (web/src/api.ts); keep it human-readable.
    error: 'MIA is not available on this deployment yet: the trading backend has not been certified here.',
    message: 'The MIA backend is not certified for this deployment. No trading, wallet or account action was performed.',
    executionMode: 'PAPER',
    live: 'LOCKED',
    gateState: 'INERT_503',
    liveLocked: true,
    commit,
  };
}

export const RUNTIME_GATE_HEADERS = Object.freeze({
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store, max-age=0',
  'retry-after': '3600',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex',
});

/** Node.js handler used by Vercel Functions. Same answer for GET, POST, OPTIONS, streams and unknown paths. */
export default function handler(_req, res) {
  res.statusCode = RUNTIME_GATE_STATUS;
  for (const [name, value] of Object.entries(RUNTIME_GATE_HEADERS)) res.setHeader(name, value);
  res.end(JSON.stringify(runtimeGateBody()));
}
