import { ditasRoutes } from '../ditas/routes.js';
import { refusalBody, refusedOnStores, sqliteApiStores, type ApiStores } from './stores.js';
import { controlRaisesRisk, PostgresEmergency } from '../exec/postgresEmergency.js';
import { acknowledgeEvidenceFindings, evaluateEvidenceIntegrity, MAX_ACKNOWLEDGE } from '../ditas/evidenceIntegrity.js';
import { recentChoiceShadows } from '../ditas/memory.js';
import { paperChoiceOutcomes } from '../ditas/execution.js';
import { assessFastMemecoinResearch, reconstructDeepFuturesResearch } from '../choice/dualResearch.js';
import { dualResearchStatus } from '../choice/dualRuntime.js';
import { FUTURES_RESEARCH_SYMBOLS, fetchFuturesResearchSnapshot } from '../providers/binanceFuturesResearch.js';
import { catalogSummary } from '../fabric/catalog.js';
import { signalTable, ENGINES, validateEngineGraph } from '../fabric/signals.js';
import { sourceRegistry } from '../fabric/sourceRegistry.js';
import { paperFillEvents } from '../exec/fillEvents.js';
import { knowledgeRoutes } from '../knowledge/routes.js';
import { analyzeChart } from '../chart/analysis.js';
import { replayChart } from '../chart/replay.js';
import { CHART_EMA_LIMIT, F02_EMA_VERSION } from '../features/indicators.js';
import { INTERVAL_MS } from '../market/types.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { runtimeWorkspaceAccess } from '@mia/contracts/workspace-access';
import * as auth from './auth.js';
import * as privy from '../security/privy.js';
import { readSessionCookie, sessionCookie } from '../security/authSession.js';
import * as totp from '../security/totp.js';
import { authMode, passphraseSignInAllowed, stepUpMethod, verifyStepUp } from '../security/stepUp.js';
import { createVerifiedBackup } from '../ops/backup.js';
import { bus } from '../core/bus.js';
import { isBusTopic, telemetry, TELEMETRY_SCHEMA_VERSION, type TelemetryEvent } from '../core/telemetry.js';
import { market } from '../market/store.js';
import { board, rejections, recentDecisions, analyzeInstrument, dexBoard, waitingCandidates } from '../market/scanner.js';
import { bubbleMap } from '../market/bubbles.js';
import { isEligibleSpot } from '../market/fabric.js';
import { assessQuality, bookImpact } from '../market/quality.js';
import { assessCexAsset } from '../safety/safety.js';
import { classifyRegime } from '../regime/regime.js';
import { readIndicators, INDICATOR_SPECIALISTS } from '../workers/indicators.js';
import { WORKERS, DOMAINS, REQUIRED_DOMAINS } from '../workers/registry.js';
import { POOL, quarantined, releaseQuarantine } from '../workers/runtime.js';
import { workerEffectiveness } from '../workers/effectiveness.js';
import { workerReliability } from '../workers/reliability.js';
import { activityFeed, overviewSnapshot } from '../dashboard/overview.js';
import { QCI_POLICY, DOMAIN_WEIGHTS, OPPOSITION_DOMAIN_WEIGHTS } from '../qci/coordinator.js';
import type { ConsensusRow } from '../qci/committedEvidence.js';
import { readConsensusDetail } from '../qci/perception.js';
import { providers } from '../providers/http.js';
import { anthropicConfigured } from '../providers/anthropic.js';
import { anthropicBudgetView } from '../providers/anthropicBudget.js';
import { providerUsageSnapshot } from '../providers/usage.js';
import { latencyReport, resetLatency } from '../core/latency.js';
import { latencyTelemetrySnapshot, resetLoopDelay } from '../qhef/qhef.js';
import { getControl, updateControl, displayMode } from '../core/mode.js';
import { acceptPolicy, currentPolicy, DEFAULT_POLICY, policyHistory } from '../risk/policy.js';
import { accountState, PAPER_ACCOUNT, openPositions } from '../portfolio/ledger.js';
import { changePaperAllocation, finalizePaperAllocation, readPaperAllocationReceipt } from '../portfolio/allocation.js';
import { PaperAllocationRequest } from '../portfolio/allocationContract.js';
import { correlation } from '../portfolio/correlation.js';
import { calendar, reconcile } from '../portfolio/calendar.js';
import * as oms from '../exec/oms.js';
import { listIncidents, acknowledgeIncident, IncidentError } from '../exec/incidents.js';
import { listJournal } from '../journal/journal.js';
import { recentNews, refreshNews } from '../news/news.js';
import { recentPrints, printThreshold } from '../whales/prints.js';
import * as lab from '../lab/lab.js';
import { STRATEGIES } from '../lab/strategies.js';
import * as wallet from '../wallet/wallet.js';
import { listNotifications, markRead, notify } from '../notify/notify.js';
import { releaseGates } from '../qa/gates.js';
import { recentAudit, verifyAuditChain } from '../core/audit.js';
import { activeEngineFence, botStatus, botStatusView } from '../bot/bot.js';
import { readiness, READINESS_PATHS } from '../ops/readiness.js';
import { configuredWatchdogKey, observeWatchdogHealth } from '../ops/watchdogHealth.js';
import { authorizeWatchdogRequest, signWatchdogHealth, watchdogRequestCredentials, WATCHDOG_PATH } from '../ops/watchdogProtocol.js';
import { currentProtectionHeartbeat, hasCurrentProtection } from '../ops/protectionHealth.js';
import { commandStatus } from '../ops/commandStatus.js';
import { SESSION_ENVIRONMENTS, SESSION_MINDS, sessionPreflight } from '../ops/sessionPreflight.js';
import { isObservedPaperSpotSession, paperSpotSessionView } from '../ops/paperSpotSessionView.js';
import { durableSessionStatus, authorizePaperSpotSession, requestPaperSpotClose, requirePaperSpotSession, suspendDurableEntries } from '../ops/durableSession.js';
import { MANDATE_LIMITS } from '../ops/tradingMandate.js';
import { paperSoakTelemetry } from '../ops/paperSoakTelemetry.js';
import { askJoe, chatHistory, dailyBriefing, JOE_TOOL_NAMES } from '../joe/joe.js';
import { all, get, isDbOpen, P, readSnapshot, tx } from '../db/db.js';
import { getSetting, setSetting } from '../core/settings.js';
import { audit } from '../core/audit.js';
import { config, inContainer } from '../config.js';
import { SCHEMA_VERSION } from '../db/migrations.js';
import { qhefReport } from '../qhef/qhef.js';
import { securityOverview, revokeOtherSessions } from '../security/security.js';
import { allowsApiOrigin } from '../security/origins.js';
import { discover } from '../market/discover.js';
import { tradingHistory, toCsv, type HistoryFilter } from '../journal/history.js';
import { recentSequences, sequenceForDecision } from '../sequence/projection.js';
import { provider, ProviderError } from '../providers/http.js';
import { limiter, RateLimitError } from '../core/ratelimit.js';
import { sha256 } from '../core/util.js';

const tokenOf = (req: FastifyRequest) => readSessionCookie(req.headers.cookie);
const PAPER_SPOT_SESSION_PATH = '/api/session/paper-spot';
const bad = (reply: FastifyReply, code: number, msg: string) => reply.code(code).send({ error: msg });
/** Step-up shares the login brute-force limits (per client + global), so it can no longer be guessed freely. */
const stepUp = (req: FastifyRequest, body: any) => verifyStepUp(
  // Legacy API clients still use the "password" field for their step-up
  // entry; in Privy mode that field is ONLY an authenticator code, never the
  // original passphrase. Canonical verifier decides based on server auth mode.
  authMode() === 'privy' ? { otp: body?.otp ?? body?.password } : { password: body?.password },
  'session:' + sha256(tokenOf(req) ?? '')
);
const passphraseOnly = () => {
  if (!passphraseSignInAllowed()) throw httpError(403, 'passphrase authentication is disabled; connect a wallet with Privy');
};
const PW = z.string().min(1).max(1024);
const SESSION_STEP_UP = z.object({ password: PW.optional(), otp: z.string().regex(/^\d{6}$/).optional() }).strict();
const EXPECTED_VERSION = z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable().optional();
const PAPER_SESSION_VERSION_CHANGED = 'PAPER_SESSION_VERSION_CHANGED';
/** Step-up proof on otherwise body-less actions; an empty or wrong proof is still refused by stepUp (403), not here. */
const STEP_UP_BODY = z.object({ password: z.string().max(1024).optional(), otp: z.string().max(12).optional() }).strict();
/** Run Session: step-up proof plus the owner's mandate (authorized capital and duration). */
const SESSION_RUN = SESSION_STEP_UP.extend({
  capitalCeiling: z.number().finite().positive().max(1e12),
  durationHours: z.number().int().min(MANDATE_LIMITS.minDurationHours).max(MANDATE_LIMITS.maxDurationHours),
  expectedSessionVersion: EXPECTED_VERSION,
});
const SESSION_CLOSE = z.strictObject({ expectedSessionVersion: EXPECTED_VERSION });
const INTERVAL = z.enum(['15m', '1h', '4h']);
/** Path ids and short query tokens: one string, bounded. Repeated query keys (arrays) are rejected as 400, never bound to SQL. */
const ID = z.string().min(1).max(150);
const idOf = (req: FastifyRequest) => z.object({ id: ID }).parse(req.params).id;
const TOKEN = z.string().trim().min(1).max(60);
const MONTH = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'month must be YYYY-MM');
const httpError = (code: number, msg: string) => Object.assign(new Error(msg), { statusCode: code });

/** An observed version protects owner commands from applying to a replacement session.
 * Backward-compatible callers can omit it. The check and mutation share the writer transaction. */
function withPaperSessionVersion<T>(expected: number | null | undefined, mutate: () => T): T {
  if (expected === undefined) return mutate();
  return tx(() => {
    const current = durableSessionStatus();
    if ((current?.version ?? null) !== expected || (current && !isObservedPaperSpotSession(current, Date.now()))) {
      throw Object.assign(httpError(409, 'The PAPER session changed. Refresh its status before requesting another action.'),
        { code: PAPER_SESSION_VERSION_CHANGED });
    }
    return mutate();
  });
}

function publishSessionChange(req: FastifyRequest) {
  try {
    bus.publish('bot', botStatusView());
  } catch (err) {
    req.log.warn({ err }, 'PAPER session committed but bot status could not be published');
  }
}
/** Programming/infrastructure faults: these are server errors (500, logged), never "bad request". */
/** Faults that must never echo their message to the browser: runtime bugs, database and network errors. */
export const isServerFault = (e: any) => e instanceof TypeError || e instanceof RangeError || e instanceof ReferenceError || e instanceof SyntaxError
  || /^ERR_SQLITE|^SQLITE/.test(String(e?.code ?? '')) || /SQLITE_|database is locked/i.test(String(e?.message ?? ''))
  // PostgreSQL driver errors carry a five-character SQLSTATE plus a severity; socket failures carry an errno code.
  || (typeof e?.severity === 'string' && /^[0-9A-Z]{5}$/.test(String(e?.code ?? '')))
  || /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN)$/.test(String(e?.code ?? ''));
// Per-session budgets for routes that call paid APIs, many upstream endpoints, or run long CPU work.
const LIMITS = { joe: limiter(10, 5), backtest: limiter(6, 2), analyze: limiter(30, 10), instrument: limiter(60, 20), news: limiter(4, 2), futuresResearch: limiter(8, 2), watchdog: limiter(12, 3) };

export async function routes(app: FastifyInstance, opts: { stores?: ApiStores } = {}) {
  // G3: on PostgreSQL every route not yet moved refuses its requests (api/stores.ts). This is the plugin's first hook,
  // so it runs before the owner-session check (which reads the session store) and covers the routes registered below.
  const stores = opts.stores ?? sqliteApiStores();
  const pgEmergency = stores.writer === 'postgres' ? new PostgresEmergency(stores.postgres) : null;
  app.addHook('onRequest', async (req, reply) => {
    if (refusedOnStores(stores, req.method, req.routeOptions?.url)) return reply.code(503).send(refusalBody);
  });
  /**
   * Error classification: 400 validation · 401/403/404/409/429 typed errors · 502/503 upstream provider failures ·
   * 500 for programming/database faults (logged with the request id, internal message NOT sent to the client).
   * Other plain Errors are business-rule rejections ("cannot remove more than available paper cash") → 400.
   * Previously every error, including crashes, became 400 and nothing was logged.
   */
  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof z.ZodError) return reply.code(400).send({ error: err.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ') });
    if (err instanceof RateLimitError) return reply.code(429).header('retry-after', String(err.retryAfterSec)).send({ error: err.message });
    // This is an upstream identity verification outage, not an incorrect owner token or a MIA code crash.
    // Preserve retryable 503 without echoing key material, JWTs or verifier internals to the browser.
    if (err instanceof privy.PrivyVerificationUnavailable) {
      req.log.warn({ requestId: req.id }, 'Privy identity verification service unavailable');
      return reply.code(503).send({ error: 'Privy verification is unavailable. Retry when the service recovers.' });
    }
    if (err instanceof ProviderError) {
      req.log.warn({ provider: err.providerId, status: err.status }, 'upstream provider failure');
      return reply.code(err.status === 404 ? 404 : err.status === 429 ? 503 : 502).send({ error: `upstream market-data provider unavailable (${err.providerId})` });
    }
    if (err instanceof oms.OmsError) return reply.code(409).send({ error: err.message });
    if (err instanceof IncidentError) return reply.code(err.statusCode).send({ error: err.message });
    if (err?.statusCode === 409 && err.code === PAPER_SESSION_VERSION_CHANGED)
      return reply.code(409).send({ error: err.message, code: PAPER_SESSION_VERSION_CHANGED });
    if (Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 500) return reply.code(err.statusCode).send({ error: String(err.message ?? err) });
    if (isServerFault(err) || (Number.isInteger(err?.statusCode) && err.statusCode >= 500)) {
      req.log.error({ err }, 'unhandled server error');
      return reply.code(500).send({ error: 'internal server error', requestId: req.id });
    }
    return reply.code(400).send({ error: String(err?.message ?? err) });
  });
  /**
   * Route-aware authentication and CSRF: only enumerated bootstrap/login/status endpoints are public.
   * NEVER exempt the entire /api/auth/* namespace: a future owner-management endpoint could otherwise
   * become publicly callable. Use Fastify's matched route (not the raw, potentially encoded URL).
   * Existing bootstrap/login clients may submit without the CSRF header; they cannot modify an
   * authenticated session other than issuing a new, verified owner login. Logout and every other
   * state-changing endpoint require the CSRF header, including future /api/auth/* endpoints.
   */
  const publicRoutes = new Set([
    '/api/health', ...READINESS_PATHS,
    '/api/auth/state', '/api/auth/privy/config',
    '/api/auth/setup', '/api/auth/login', '/api/auth/privy/login', '/api/auth/logout',
  ]);
  const csrfExemptSignIn = new Set(['/api/auth/setup', '/api/auth/login', '/api/auth/privy/login']);
  app.addHook('onRequest', async (req, reply) => {
    const route = req.routeOptions?.url ?? '';
    const socket = req.raw.socket;
    const scheme = config.secureCookie || ('encrypted' in socket && socket.encrypted === true) ? 'https' : 'http';
    if (!allowsApiOrigin(req.headers, scheme, config.publicOrigin)) return bad(reply, 403, 'browser origin not allowed');
    // The exact GET machine endpoint checks its independent challenge proof before
    // any database read. Never extend this exemption to HEAD, POST or other routes.
    if (route === WATCHDOG_PATH && req.method === 'GET' && req.raw.url === WATCHDOG_PATH) return;
    // Owner-session lookup itself reads SQLite. For this observation, do not reopen missing storage to authenticate.
    if (route === PAPER_SPOT_SESSION_PATH && !isDbOpen()) return bad(reply, 503, 'PAPER session observation unavailable');
    if (!publicRoutes.has(route) && !auth.validSession(tokenOf(req)))
      return bad(reply, 401, 'authentication required');
    if (req.method !== 'GET' && !csrfExemptSignIn.has(route) && req.headers['x-mia-csrf'] !== '1')
      return bad(reply, 403, 'missing CSRF header');
  });
  const limit = (req: FastifyRequest, l: keyof typeof LIMITS, what: string) => LIMITS[l].take(sha256(tokenOf(req) ?? req.ip), what);

  await ditasRoutes(app);
  await knowledgeRoutes(app);
  app.get('/api/session/preflight', async (req) => {
    const { mind, environment } = z.object({ mind: z.enum(SESSION_MINDS), environment: z.enum(SESSION_ENVIRONMENTS) }).strict().parse(req.query);
    return sessionPreflight(botStatus, mind, environment);
  });
  app.get(PAPER_SPOT_SESSION_PATH, async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    return paperSpotSessionView(botStatus);
  });
  app.get('/api/session/paper-soak', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    return paperSoakTelemetry();
  });
  app.post('/api/session/paper-spot/run', async (req) => {
    const { capitalCeiling, durationHours, expectedSessionVersion, ...proof } = SESSION_RUN.parse(req.body ?? {});
    stepUp(req, proof);
    const fence = activeEngineFence();
    if (!fence) throw httpError(409, 'The active engine must authorize a paper session.');
    const session = withPaperSessionVersion(expectedSessionVersion, () =>
      authorizePaperSpotSession(botStatus, fence, { capitalCeiling, durationHours, authorizedBy: `owner:${stepUpMethod()}` }));
    publishSessionChange(req);
    return { state: session.state };
  });
  app.post('/api/session/paper-spot/close', async (req) => {
    const { expectedSessionVersion } = SESSION_CLOSE.parse(req.body ?? {});
    const session = withPaperSessionVersion(expectedSessionVersion, requestPaperSpotClose);
    publishSessionChange(req);
    return { state: session?.state ?? 'CLOSED' };
  });
  // ── protection incidents (persistent; owner acknowledgement) ──
  app.get('/api/risk/incidents', async (req) => listIncidents(z.object({ all: z.enum(['0', '1']).default('0') }).parse(req.query).all === '1'));
  app.post('/api/risk/incidents/:id/ack', async (req) => {
    const { id } = z.object({ id: z.string().min(1).max(80) }).parse(req.params);
    const { note } = z.object({ note: z.string().trim().min(3).max(1000) }).strict().parse(req.body);
    return acknowledgeIncident('owner', id, note);
  });

  // ── auth ──
  // Readiness (unauthenticated, states and ages only): 200 when every check passes, 503 otherwise.
  for (const path of READINESS_PATHS) app.get(path, async (_req, reply) => { const r = readiness(botStatus); return reply.code(r.ready ? 200 : 503).send(r); });
  app.get(WATCHDOG_PATH, {exposeHeadRoute:false}, async (req, reply) => {
    reply.header('cache-control','no-store');
    LIMITS.watchdog.take(req.ip, 'watchdog');
    const key = configuredWatchdogKey();
    if (!key) return bad(reply, 404, 'watchdog unavailable');
    const credentials = watchdogRequestCredentials(req.method, req.raw.url, req.raw.rawHeaders);
    if (!credentials || !await authorizeWatchdogRequest(key, credentials.nonce, credentials.authorization))
      return bad(reply, 401, 'watchdog authentication required');
    const health = observeWatchdogHealth(botStatus, credentials.nonce);
    return reply.code(health.ready ? 200 : 503).send(await signWatchdogHealth(key, health));
  });
  app.get('/api/health', async () => ({ ok: true, version: '4.1.0', schema: SCHEMA_VERSION, setup: auth.isSetup(), offline: config.offline }));
  app.get('/api/auth/state', async (req, reply) => {
    reply.header('cache-control', 'no-store, max-age=0');
    return readSnapshot(() => {
      const mode = authMode();
      const sessionExpiresAt = auth.activeSessionExpiry(tokenOf(req));
      const authenticated = sessionExpiresAt !== null;
      const walletOwnerId = authenticated && mode === 'privy' ? privy.getLink()?.userId : undefined;
      return { mode, setup: auth.isSetup(), authenticated, privy: privy.privyPublicConfig(),
        ...(sessionExpiresAt === null ? {} : { workspaceAccess: runtimeWorkspaceAccess, stepUp: stepUpMethod(),
          sessionTtlMs: Math.max(0, sessionExpiresAt - Date.now()) }),
        ...(walletOwnerId ? { walletOwnerId } : {}) };
    });
  });
  app.post('/api/auth/setup', async (req, reply) => {
    // First-run setup is only accepted from this machine: on a 0.0.0.0 bind any visitor could otherwise claim ownership.
    // Containers/Codespaces reach MIA through a port forwarder (never loopback), so they are allowed too.
    passphraseOnly();
    if (!auth.isSetup() && !isLoopback(req.ip) && !inContainer() && process.env.MIA_ALLOW_REMOTE_SETUP !== '1') throw httpError(403, 'first-time setup must be done from the machine running MIA (open http://localhost:' + config.port + '/), or set MIA_ALLOW_REMOTE_SETUP=1');
    const { password } = z.object({ password: PW }).parse(req.body); auth.setupOwner(password); return issue(reply, auth.login(password, req.ip));
  });
  app.post('/api/auth/login', async (req, reply) => {
    passphraseOnly();
    const { password } = z.object({ password: PW }).parse(req.body);
    return issue(reply, auth.login(password, req.ip));
  });
  // Real Privy identity verification: never trust an address, a client-side
  // "connected" flag, or a browser-supplied owner role.
  app.post('/api/auth/privy/login', async (req, reply) => {
    if (authMode() !== 'privy') throw httpError(403, 'wallet login is disabled in offline recovery mode');
    const { accessToken } = privy.privySignInBody.parse(req.body);
    const token = await privy.loginWithPrivy(accessToken, req.ip, { backup: () => { createVerifiedBackup(); } });
    return issue(reply, token);
  });
  app.get('/api/auth/privy/config', async () => privy.privyPublicConfig());
  app.post('/api/auth/logout', async (req, reply) => { auth.logout(tokenOf(req)); reply.header('set-cookie', sessionCookie(undefined, config.secureCookie)); return { ok: true }; });
  app.post('/api/settings/password', async (req) => {
    passphraseOnly();
    const b = z.object({ current: PW, next: PW }).parse(req.body);
    auth.changePassword(b.current, b.next, req.ip); return { ok: true };
  });
  app.get('/api/security/2fa', async () => totp.twoFactorStatus());
  app.post('/api/security/2fa/begin', async (req) => {
    const input = z.object({
      consoleCode: z.string().max(64).optional(), otp: z.string().max(16).optional(),
      password: z.string().max(1024).optional(),
    }).strict().parse(req.body ?? {});
    // Never regard a proxy/forwarded source address as independent physical
    // control of the server. Initial enrollment needs the server console code.
    return totp.beginEnrollment(
      { consoleCode: input.consoleCode, otp: input.otp, ...(passphraseSignInAllowed() ? { password: input.password } : {}) },
      'session:' + sha256(tokenOf(req) ?? ''), { directLocal: false, log: (line) => app.log.warn(line) }
    );
  });
  app.post('/api/security/2fa/confirm', async (req) => {
    const { otp } = z.object({ otp: z.string().regex(/^\d{6}$/) }).strict().parse(req.body);
    return totp.confirmEnrollment(otp, 'session:' + sha256(tokenOf(req) ?? ''));
  });
  function issue(reply: FastifyReply, token: string) { reply.header('set-cookie', sessionCookie(token, config.secureCookie)); return { ok: true }; }

  // ── live stream (SSE) ──
  const maxStreamFrameBytes = 64 * 1024;
  const maxStreamBufferedBytes = 256 * 1024;
  // Hijacked SSE responses never finish on their own; end them when the server closes so graceful shutdown can finish
  // draining instead of waiting for the forced exit. Finite requests still drain normally.
  const openStreams = new Set<() => void>();
  app.addHook('preClose', async () => { for (const close of [...openStreams]) close(); });
  app.get('/api/stream', (req, reply) => {
    // Read-only telemetry: optional topic filter, ids for gap-free reconnection (Last-Event-ID), resync when impossible.
    const query = z.object({ topics: z.string().max(400).optional(), lastEventId: z.string().max(64).optional() }).strict().parse(req.query);
    const topics = query.topics?.split(',').map((t) => t.trim()).filter(Boolean);
    if (topics && (!topics.length || topics.some((t) => !isBusTopic(t)))) return bad(reply, 400, 'unknown stream topic');
    const wanted = topics ? new Set(topics) : null;
    const header = req.headers['last-event-id'];
    const lastEventId = (typeof header === 'string' ? header : undefined) ?? query.lastEventId;
    if (lastEventId !== undefined && lastEventId.length > 64) return bad(reply, 400, 'invalid last event id');
    if (openStreams.size >= 20) return bad(reply, 503, 'too many open live streams');
    const token = tokenOf(req);
    const expiresAt = auth.activeSessionExpiry(token);
    if (expiresAt === null) return bad(reply, 401, 'authentication required');
    reply.hijack(); // we own the raw socket from here; Fastify must not try to send a second response
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-content-type-options': 'nosniff', 'x-request-id': String(req.id) });
    let closed = false;
    const authorized = () => {
      try { return auth.validSession(token); }
      catch { req.log.warn('live stream session verification unavailable'); return false; }
    };
    const close = (discard = false) => {
      if (closed) return;
      closed = true;
      openStreams.delete(close);
      unsubscribe();
      clearInterval(keepAlive);
      clearTimeout(expiry);
      if (discard || !authorized()) reply.raw.destroy();
      else reply.raw.end();
    };
    openStreams.add(close);
    const write = (frame: string) => {
      if (closed) return;
      if (!authorized()) { close(true); return; }
      const bytes = Buffer.byteLength(frame);
      if (bytes > maxStreamFrameBytes || reply.raw.writableLength + bytes > maxStreamBufferedBytes) {
        close(true);
        return;
      }
      reply.raw.write(frame);
    };
    const send = (e: TelemetryEvent) => {
      if (closed || (wanted && !wanted.has(e.topic))) return;
      let data: string | undefined;
      try { data = JSON.stringify(e.payload ?? null); }
      catch { close(true); return; }
      write(`id: ${e.id}\nevent: ${e.topic}\ndata: ${data ?? 'null'}\n\n`);
    };
    // Subscribe before replaying so nothing published in between is lost.
    let replayedThrough = 0;
    const unsubscribe = telemetry.subscribe((e) => { if (e.sequence > replayedThrough) send(e); });
    const keepAlive = setInterval(() => write(': ka\n\n'), 20_000);
    // Timers can fire a millisecond before the wall clock reaches the deadline; never close early.
    const expireAtDeadline = (): NodeJS.Timeout => setTimeout(() => {
      if (Date.now() >= expiresAt) close(true);
      else expiry = expireAtDeadline();
    }, Math.max(1, expiresAt - Date.now()));
    let expiry = expireAtDeadline();
    reply.raw.once('close', () => close(true));
    reply.raw.once('error', () => close(true));
    // The hello frame carries an SSE id: so a reconnecting browser resends it
    // as Last-Event-ID (EventSource only resends ids from SSE frames, it does
    // not read the lastEventId in this JSON body) and the server can replay
    // exactly what was missed, or send resync when the id cannot be replayed.
    write(`: connected\nid: ${telemetry.lastId}\nevent: hello\ndata: ${JSON.stringify({ schemaVersion: TELEMETRY_SCHEMA_VERSION, lastEventId: telemetry.lastId })}\n\n`);
    if (lastEventId !== undefined) {
      const replay = telemetry.since(lastEventId);
      if (replay.resync) write(`event: resync\ndata: ${JSON.stringify({ reason: replay.reason })}\n\n`);
      else for (const e of replay.events) {
        if (closed) break;
        send(e);
        replayedThrough = e.sequence;
      }
    }
  });

  // ── shell / overview ──
  app.get('/api/shell', async () => {
    const ctl = getControl(); const acct = accountState(); const pv = providers(); const gates = releaseGates(); const pol = currentPolicy()?.policy;
    const stale = market.tickersFetchedAt ? Date.now() - market.tickersFetchedAt > 60_000 : true;
    return { mode: ctl.mode, display: displayMode(ctl), control: ctl, bot: botStatusView(), account: { equity: acct.equity, dailyPnlPct: acct.dailyPnlPct, weeklyPnlPct: acct.weeklyPnlPct, drawdownPct: acct.drawdownPct, openRiskPct: acct.openRiskPct, openCount: acct.openCount, deposits: acct.deposits, consecutiveLosses: acct.consecutiveLosses, marksMissing: acct.marksMissing.length },
      policyAccepted: !!pol, riskLimits: pol ? { dailyLossPct: pol.dailyLossPct, weeklyLossPct: pol.weeklyLossPct, drawdownWarnPct: pol.drawdownWarnPct, drawdownHaltPct: pol.drawdownHaltPct, maxOpenRiskPct: pol.maxOpenRiskPct, maxConsecutiveLosses: pol.maxConsecutiveLosses } : null,
      dataHealth: { stale, tickersAt: market.tickersFetchedAt, scanAt: market.lastScanAt, live: pv.filter((p) => p.status === 'LIVE').length, degraded: pv.filter((p) => p.status === 'DEGRADED' || p.status === 'DOWN').length },
      unread: get<{ n: number }>('SELECT COUNT(*) n FROM notifications WHERE read=0')!.n, gates: gates.summary, liveAllowed: gates.liveAllowed, offline: config.offline, scanIntervalMs: config.scanIntervalMs, tickerIntervalMs: config.tickerIntervalMs, serverTime: Date.now() };
  });
  app.get('/api/overview', async () => overviewSnapshot());
  app.get('/api/activity', async () => ({ activity: activityFeed() }));

  // ── markets ──
  app.get('/api/markets', async () => ({ tickers: [...market.tickers.values()].filter((t) => t.quoteVolume > 1e6 && isEligibleSpot(t.base, t.quote)).sort((a, b) => b.quoteVolume - a.quoteVolume).slice(0, 300), universe: market.universe, asOf: market.tickersFetchedAt }));
  app.get('/api/markets/search', async (req) => { const q = z.object({ q: z.string().max(30).default('') }).parse(req.query).q.toUpperCase(); return [...market.instruments.values()].filter((i) => i.symbol.includes(q) || i.base.startsWith(q)).slice(0, 20).map((i) => ({ id: i.id, symbol: i.symbol, base: i.base })); });
  app.get('/api/instrument/:symbol', async (req, reply) => {
    // Validated BEFORE indexing d.engines: an unknown value (5m, 1d, __proto__) used to crash the handler.
    const { interval: iv } = z.object({ interval: INTERVAL.default('1h') }).parse(req.query ?? {});
    const symbol = z.object({ symbol: z.string().min(1).max(20).regex(/^[A-Za-z0-9._-]+$/) }).parse(req.params).symbol;
    const i = market.bySymbol(symbol);
    // Unknown symbol (catalogue loaded) ⇒ 404. Offline / catalogue still loading is a normal state the page polls
    // through, so it stays 200 with `unavailable` (a 503 every 15 s would read as a fault during every startup).
    if (!i) { const reason = market.instruments.size ? 'Symbol is not a listed Binance spot pair.' : config.offline ? 'Market data is disabled (offline mode).' : 'Market data is still loading — try again in a few seconds.'; return reply.code(market.instruments.size ? 404 : 200).send({ unavailable: true, reason, error: reason }); }
    if (!market.deep.has(i.id) && !config.offline) {
      limit(req, 'instrument', 'loading a new instrument');
      const { refreshDeep } = await import('../market/fabric.js'); await refreshDeep([i.id]);
      if (!market.deep.get(i.id)?.engines['1h'].last) { const reason = 'Market data provider did not return candles for this symbol — try again shortly.'; return reply.code(503).send({ unavailable: true, reason, error: reason }); }
    }
    const d = market.deep.get(i.id);
    const engine = d?.engines[iv];
    const f = d ? { '15m': d.engines['15m'].last, '1h': d.engines['1h'].last, '4h': d.engines['4h'].last } : {};
    const observedAt = Date.now();
    const points = engine?.chartEmaObservations() ?? [];
    const integrityIssues = [...(d?.integrityIssues?.[iv] ?? [])];
    const prefixReceipt = engine?.chartEmaInputsAvailableThrough();
    if ((prefixReceipt != null && prefixReceipt > observedAt)
        || points.some(point => point.knownAt !== null
          && (point.knownAt < point.t + INTERVAL_MS[iv] || point.knownAt > observedAt))) {
      integrityIssues.push('candle receipt clock failed validation');
    }
    const chartIntelligence = analyzeChart(i.id, iv, engine?.candles ?? [], observedAt, {
      observations: points, integrityIssues, atrSlope: engine?.chartAtrSlope(iv, observedAt),
    });
    const chartBlocked = integrityIssues.length > 0
      || (points.length > 0 && chartIntelligence.issues.some(issue => issue !== 'stale candle history'));
    const state = chartBlocked ? 'INTEGRITY_BLOCKED' : points.length === 0 ? 'UNAVAILABLE'
      : chartIntelligence.issues.includes('stale candle history') ? 'STALE' : 'AVAILABLE';
    const emaSeries = { schemaVersion: 'mia.chart-ema.v1', instrumentId: i.id, interval: iv, state, observedAt,
      formulaId: 'F02', formulaVersion: F02_EMA_VERSION, points: chartBlocked ? [] : points };
    return { chartIntelligence, emaSeries, instrument: i, ticker: market.tickers.get(i.id) ?? null, candles: d ? [...d.engines[iv].candles.slice(-CHART_EMA_LIMIT), ...(d.forming[iv] ? [{ ...d.forming[iv], forming: true }] : [])] : [], features: engine?.last ?? null,
      book: d?.book ? { bids: d.book.bids.slice(0, 20), asks: d.book.asks.slice(0, 20), ts: d.book.ts } : null, impact: bookImpact(d?.book ?? null, 'buy', 10_000), cross: d?.cross ?? {},
      quality: assessQuality(i.id), safety: assessCexAsset(i.id), regime: classifyRegime(d?.engines['1h'].last ?? null), indicators: readIndicators(f), prints: recentPrints(500).filter((p) => p.instrumentId === i.id).slice(0, 30) };
  });
  // Bounded research-only replay. Uses owner-supplied history and the existing auth/CSRF gate.
  app.post('/api/chart/replay', async (req) => {
    const candle = z.object({ t: z.number().finite().nonnegative(), o: z.number().positive(), h: z.number().positive(), l: z.number().positive(), c: z.number().positive(), v: z.number().nonnegative(), closeTime: z.number().finite().optional() });
    const b = z.object({ instrument: z.string().min(1).max(100), timeframe: z.enum(['15m', '1h', '4h']), candles: z.array(candle).min(1).max(2000), visibleBars: z.number().int().positive().max(2000) }).parse(req.body);
    return replayChart(b.instrument, b.timeframe, b.candles, b.visibleBars);
  });
  app.get('/api/fx', async () => ({ series: market.fx, asOf: market.fxFetchedAt, note: 'ECB daily reference rates via Frankfurter — not tradeable quotes.' }));
  app.get('/api/bubbles', async (req) => bubbleMap(z.object({ limit: z.coerce.number().int().min(1).max(500).default(150), minVolume: z.coerce.number().min(0).default(1e6) }).parse(req.query ?? {})));
  app.get('/api/dex', async () => ({ pairs: dexBoard(), asOf: market.dexFetchedAt, note: 'DEX discovery is research only. Full contract, pool and sell-route verification remains required.' }));

  // ── scanner / decisions ──
  app.get('/api/scanner', async () => ({ board: [...board.values()].sort((a, b) => b.quoteVolume - a.quoteVolume), decisions: recentDecisions().map(slim), rejections: rejections.slice(-150).reverse(), waitingCapacity: waitingCandidates(), lastScanAt: market.lastScanAt, strategies: STRATEGIES.map((s) => ({ id: s.id, name: s.name, version: s.version, interval: s.interval, regimes: s.suitableRegimes, description: s.description })) }));
  // Authenticated research and replay views.
  app.get('/api/fabric/catalog', async () => catalogSummary());
  app.get('/api/fabric/synapse', async () => ({
    schemaVersion: 'synapse.v2' as const,
    signals: signalTable(), engines: ENGINES, graphErrors: validateEngineGraph(), sources: sourceRegistry(),
    dispatcher: 'NOT_WIRED: producers still publish on the in-process bus; the SYNAPSE dispatcher is tested but not yet attached',
  }));
  app.get('/api/fabric/events', async (req) => {
    const query = z.object({
      after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
      limit: z.coerce.number().int().min(1).max(100).default(50),
    }).parse(req.query ?? {});
    return paperFillEvents(query.after, query.limit);
  });
  app.get('/api/choice/dual/status', async () => dualResearchStatus());
  app.get('/api/choice/dual/fast', async () => {
    const { fast } = dualResearchStatus();
    return !fast.stale && fast.result?.sourceAsOf === market.dexFetchedAt ? fast.result
      : assessFastMemecoinResearch(market.dex, market.dexFetchedAt);
  });
  app.get('/api/choice/dual/deep', async (req) => {
    limit(req, 'futuresResearch', 'futures chart research');
    const { symbol } = z.object({
      symbol: z.enum(FUTURES_RESEARCH_SYMBOLS).default('BTCUSDT'),
    }).parse(req.query ?? {});
    try {
      if (config.offline) throw new Error('FUTURES_RESEARCH_OFFLINE');
      const snapshot = await fetchFuturesResearchSnapshot(symbol);
      return reconstructDeepFuturesResearch(snapshot, Date.now());
    } catch (error: unknown) {
      return {
        version: 'mia-dual-research-v1' as const, lane: 'DEEP_FUTURES' as const,
        rolloutMode: 'RESEARCH_ONLY' as const, tradingAuthority: false as const,
        market: 'CRYPTO_PERPETUAL_FUTURES' as const, symbol,
        state: 'NO_TRADE' as const, reason: 'FUTURES_SOURCE_UNAVAILABLE_OR_INVALID',
        errorClass: error instanceof Error && error.message.startsWith('UNUSABLE_FUTURES_CANDLES')
          ? 'INVALID_CANDLES' : 'PROVIDER_UNAVAILABLE',
        plan: null,
      };
    }
  });
  app.get('/api/choice/shadow', async (req) => {
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }).parse(req.query ?? {});
    const rounds = recentChoiceShadows(limit);
    const compared = rounds.flatMap((round) => [round.firstEligibleDecisionId, round.selectedDecisionId])
      .filter((id): id is string => typeof id === 'string');
    return {
      rolloutMode: 'SHADOW_ONLY' as const,
      releaseReadiness: 'NOT_CERTIFIED' as const,
      reason: 'Active allocation requires prospective paper evidence based on net expectancy and a validated reservation lifecycle.',
      tradingAuthority: false,
      rounds,
      observedPaperOutcomes: paperChoiceOutcomes(compared),
    };
  });
  app.get('/api/decisions', async (req) => { const q = z.object({ decision: TOKEN.optional() }).parse(req.query); return all<any>(`SELECT id, instrument, strategy, decision, score, risk_decision, created_at FROM decisions ${q.decision ? 'WHERE decision=?' : ''} ORDER BY created_at DESC LIMIT 300`, ...(q.decision ? [q.decision] : [])); });
  // Non-authoritative sequence observability over existing decisions, OMS, ledger, and DITAS records.
  // Uses the shared onRequest auth gate; no execution, writes, or mode transitions.
  app.get('/api/sequence', async (req) => {
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(50).default(25) }).strict().parse(req.query ?? {});
    return { advisoryOnly: true, items: recentSequences(limit) };
  });
  app.get('/api/sequence/:id', async (req, reply) => {
    const projection = sequenceForDecision(idOf(req));
    return projection ?? bad(reply, 404, 'not found');
  });
  app.get('/api/decisions/:id', async (req, reply) => {
    const row = get<{ report: string } & (ConsensusRow | { id: null })>(
      `SELECT d.report, c.* FROM decisions d
       LEFT JOIN consensus_records c ON c.id=d.consensus_id AND c.candidate_id=d.candidate_id AND c.instrument=d.instrument
       WHERE d.id=?`, idOf(req),
    );
    if (!row) return bad(reply, 404, 'not found');
    const report = P<{ consensus?: { id?: unknown } | null } | null>(row.report);
    // Reanalysis can record multiple rounds for the same candidate. Require the original report's link.
    const consensus = row.id !== null && report?.consensus?.id === row.id
      ? readConsensusDetail(row) : null;
    return { report, consensus };
  });
  app.post('/api/analyze', async (req) => { const { symbol, strategyId } = z.object({ symbol: z.string().min(1).max(20), strategyId: z.string().max(60).optional() }).parse(req.body); const i = market.bySymbol(symbol); if (!i) throw httpError(404, 'unknown symbol'); limit(req, 'analyze', 'analysis'); return analyzeInstrument(i.id, strategyId); });

  // ── AI intelligence (workers / QCI) ──
  // Outcome-linked worker reliability (performance memory): read-only, never changes weights or thresholds.
  app.get('/api/intelligence/reliability', async () => workerReliability());
  app.get('/api/intelligence', async () => {
    const stats = new Map(all<any>('SELECT * FROM worker_stats').map((s) => [s.worker_id, s]));
    const recs = all<any>('SELECT id, instrument, state, created_at, record FROM consensus_records ORDER BY created_at DESC LIMIT 40').map((r) => { const x = P<any>(r.record); delete x.packets; return x; });
    return { workers: WORKERS.map((w) => ({ id: w.id, name: w.name, domain: w.domain, version: w.version, dependencyGroup: w.dependencyGroup, sources: w.sourceIds, mandatory: !!w.mandatory, canVeto: !!w.canVeto, quarantined: quarantined.has(w.id), stats: stats.get(w.id) ?? null, capability: w.capability, pending: w.capability === 'PROVIDER_BLOCKED' })),
      effectiveness: workerEffectiveness().summary,
      indicatorSpecialists: [...INDICATOR_SPECIALISTS.map((x) => ({ id: x.id, name: x.s.name, interval: x.iv })), { id: 'IND-49', name: 'EMA20 vs EMA50', interval: '1h' }, { id: 'IND-50', name: 'EMA50 vs EMA200', interval: '4h' }],
      domains: DOMAINS.map((d) => ({ domain: d, weight: DOMAIN_WEIGHTS[d], oppositionWeight: OPPOSITION_DOMAIN_WEIGHTS[d], required: REQUIRED_DOMAINS.includes(d), workers: WORKERS.filter((w) => w.domain === d).length })), policy: QCI_POLICY, pool: POOL, consensus: recs,
      note: 'Workers are deterministic, versioned evaluators running in a bounded pool — not LLM agents. Confidence is NOT_CALIBRATED until walk-forward calibration is performed.' };
  });
  app.get('/api/consensus/:id', async (req, reply) => {
    const row = get<ConsensusRow>('SELECT * FROM consensus_records WHERE id=?', idOf(req));
    if (!row) return bad(reply, 404, 'not found');
    return readConsensusDetail(row) ?? bad(reply, 500, 'consensus record unavailable');
  });
  // Evidence integrity: entries pause while closed-trade evidence is broken; acknowledging re-enables risk, so step-up.
  app.get('/api/evidence-integrity', async () => evaluateEvidenceIntegrity());
  app.post('/api/evidence-integrity/acknowledge', async (req) => {
    const hash = z.string().regex(/^[0-9a-f]{64}$/);
    // The client sends each record exactly as reviewed; the server acknowledges it only if it is still that version.
    const reviewed = z.object({ positionId: z.string().min(1).max(150), kind: z.enum(['MISMATCH', 'TAMPERED']), storedHash: z.string().min(1).max(128), contentHash: hash.nullable() }).strict();
    const b = z.object({ records: z.array(reviewed).min(1).max(MAX_ACKNOWLEDGE), password: PW.optional(), otp: z.string().regex(/^\d{6}$/).optional() }).strict().parse(req.body ?? {});
    stepUp(req, b);
    return acknowledgeEvidenceFindings('owner', b.records);
  });
  app.post('/api/workers/:id/release', async (req) => {
    const id = idOf(req); const b = z.object({ password: PW.optional() }).strict().parse(req.body ?? {});
    stepUp(req, b); releaseQuarantine('owner', id); audit('owner', 'worker.release', { id }); return { ok: true };
  });

  // ── risk center ──
  app.get('/api/risk', async () => {
    const acct = accountState(); const pos = openPositions();
    const corr = pos.map((a) => pos.map((b) => correlation(a.instrument, b.instrument)));
    return { policy: currentPolicy(), defaults: DEFAULT_POLICY, history: policyHistory().slice(0, 20), account: acct, control: getControl(), display: displayMode(), positions: pos, correlation: { instruments: pos.map((p) => p.instrument), matrix: corr }, protection: oms.protectPositions(), incidents: listIncidents(), gates: releaseGates() };
  });
  app.post('/api/risk/policy', async (req) => { const b = z.object({ policy: z.unknown(), password: PW.optional() }).strict().parse(req.body ?? {}); stepUp(req, b); return acceptPolicy('owner', b.policy); });
  app.post('/api/control', async (req, reply) => {
    const strategies = z.array(z.string().max(60)).max(50).optional();
    const b = z.object({
      mode: z.enum(['OBSERVE', 'PAPER', 'APPROVAL', 'BOUNDED_LIVE']).optional(),
      pausedNewOrders: z.boolean().optional(), emergency: z.boolean().optional(),
      disabledStrategies: strategies, expectedDisabledStrategies: strategies, password: PW.optional(),
    }).parse(req.body);
    const { password, expectedDisabledStrategies, ...patch } = b;
    if (pgEmergency) {
      const r = await pgEmergency.control('owner', patch, expectedDisabledStrategies);
      if (r.ok) return r.control;
      if (r.reason === 'STALE_STRATEGIES') throw httpError(409, 'Strategy controls changed. Check the refreshed list before trying again.');
      // Risk-raising changes need the owner step-up, which moves with group D (API_POSTGRES_PLAN.md step 5).
      return reply.code(503).send(refusalBody);
    }
    // Anything that INCREASES risk needs the passphrase: mode changes, clearing an emergency, resuming after a pause,
    // and re-enabling strategies (the last two previously needed only a session).
    const cur = getControl();
    // Reject a stale owner view before counting a failed proof or consuming a one-time code.
    const expected = expectedDisabledStrategies ?? (patch.disabledStrategies ? cur.disabledStrategies : undefined);
    const checkStrategies = (actual: string[]) => {
      if (expected && JSON.stringify(expected) !== JSON.stringify(actual)) {
        throw httpError(409, 'Strategy controls changed. Check the refreshed list before trying again.');
      }
    };
    if (expectedDisabledStrategies) checkStrategies(cur.disabledStrategies);
    if (controlRaisesRisk(cur, patch)) stepUp(req, b);
    return tx(() => {
      const paperRequested = patch.mode === 'PAPER' || patch.mode === 'APPROVAL';
      const current = getControl();
      // Guard the actual full-list write against changes since authorization, including for older clients.
      checkStrategies(current.disabledStrategies);
      if (paperRequested) requirePaperSpotSession();
      const changed = (patch.mode !== undefined && patch.mode !== current.mode)
        || (patch.pausedNewOrders !== undefined && patch.pausedNewOrders !== current.pausedNewOrders)
        || (patch.emergency !== undefined && patch.emergency !== current.emergency)
        || (patch.disabledStrategies !== undefined && JSON.stringify(patch.disabledStrategies) !== JSON.stringify(current.disabledStrategies));
      if (!changed) return current;
      if (durableSessionStatus()?.state === 'RUNNING') {
        suspendDurableEntries(patch.emergency ? 'EMERGENCY_HALT' : 'RISK_HALT');
      }
      return updateControl('owner', patch, (m) => {
        if (m === 'BOUNDED_LIVE') { const g = releaseGates(); if (!g.liveAllowed) return { ok: false, reason: `BOUNDED_LIVE blocked: ${g.summary}. No live venue adapter or isolated signer exists in this build.` }; }
        if ((m === 'PAPER' || m === 'APPROVAL') && !currentPolicy()) return { ok: false, reason: 'accept a risk policy before enabling paper execution' };
        return { ok: true };
      });
    });
  });
  app.post('/api/emergency/:action', async (req, reply) => {
    const a = z.object({ action: z.string().max(40) }).parse(req.params).action; const b = z.object({ confirm: z.string().max(40).optional(), password: PW.optional() }).strict().parse(req.body ?? {});
    if (pgEmergency) {
      if (a === 'pause') return pgEmergency.pause('owner');
      if (a === 'cancel-pending') return pgEmergency.cancelPending('owner');
      if (a === 'protect') return pgEmergency.protect();
      if (a === 'stop') return pgEmergency.stop('owner');
      // Close-all needs the owner step-up check, which moves with group D (API_POSTGRES_PLAN.md step 5).
      if (a === 'close-all') return reply.code(503).send(refusalBody);
      throw httpError(404, 'unknown emergency action');
    }
    if (a === 'pause') {
      const result = oms.pauseNewOrders('owner');
      suspendDurableEntries('RISK_HALT');
      return result;
    }
    if (a === 'cancel-pending') return oms.cancelPendingEntries('owner');
    if (a === 'protect') return oms.protectPositions(true);
    if (a === 'stop') {
      const result = oms.emergencyStop('owner');
      const session = durableSessionStatus();
      if (session && session.state !== 'CLOSED') suspendDurableEntries('EMERGENCY_HALT');
      return result;
    }
    if (a === 'close-all') { stepUp(req, b); return oms.closeAllPositions('owner', b.confirm ?? ''); }
    throw httpError(404, 'unknown emergency action');
  });

  // ── bot account / portfolio / orders ──
  app.get('/api/bot', async () => {
    const account = accountState();
    const status = botStatusView(account);
    return {
      status, account, command: commandStatus(status),
      positions: oms.listPositions('OPEN'),
      pending: all("SELECT * FROM orders WHERE account=? AND venue=? AND purpose='ENTRY' AND status='PENDING_APPROVAL' ORDER BY created_at DESC", PAPER_ACCOUNT, oms.VENUE),
      strategies: lab.listStrategies(),
      ledger: all('SELECT * FROM ledger_entries WHERE account=? ORDER BY ts DESC LIMIT 100', PAPER_ACCOUNT),
    };
  });
  app.post('/api/bot/allocation', async (req) => {
    const b = PaperAllocationRequest.partial({ requestId: true }).parse(req.body);
    const allocationReceipt = changePaperAllocation(b);
    return { ...accountState(), allocationReceipt };
  });
  const allocationReceiptPath = z.object({ requestId: PaperAllocationRequest.shape.requestId }).strict();
  app.get('/api/bot/allocation/:requestId', async (req, reply) => {
    const { requestId } = allocationReceiptPath.parse(req.params);
    reply.header('cache-control', 'no-store');
    return readPaperAllocationReceipt(requestId);
  });
  app.post('/api/bot/allocation/:requestId/finalize', async (req) => {
    const { requestId } = allocationReceiptPath.parse(req.params);
    z.strictObject({}).parse(req.body ?? {});
    return finalizePaperAllocation(requestId);
  });
  app.get('/api/portfolio', async () => {
    const acct = accountState(); const pos = oms.listPositions();
    const curve = all<any>("SELECT closed_at t, realized_pnl p FROM positions WHERE status='CLOSED' ORDER BY closed_at"); let eq = acct.deposits; const equityCurve = curve.map((c) => ({ t: c.t, equity: (eq += c.p) }));
    return { account: acct, open: pos.filter((p) => p.status === 'OPEN'), closed: pos.filter((p) => p.status === 'CLOSED').slice(0, 200), equityCurve, reconciliation: reconcile(), external: { wallets: 'PENDING: on-chain RPC not configured', exchanges: 'PENDING: read-only exchange API keys not configured' } };
  });
  app.get('/api/orders', async () => oms.listOrders(300));
  app.post('/api/orders/:id/approve', async (req) => {
    if (!durableSessionStatus()) return oms.decideApproval(idOf(req), true);
    const fence = activeEngineFence();
    const at = Date.now();
    if (!fence || !currentProtectionHeartbeat(botStatus.lastMonitorAt, botStatus.monitorFailing, at) ||
        !hasCurrentProtection(fence, at, botStatus.lastMonitorAt)) {
      throw httpError(409, 'Paper approval requires the active engine and a current protection check.');
    }
    return oms.decideApproval(idOf(req), true, fence);
  });
  app.post('/api/orders/:id/reject', async (req) => oms.decideApproval(idOf(req), false));
  app.post('/api/positions/:id/close', async (req) => oms.closePosition('owner', idOf(req)));

  // ── journal / calendar ──
  app.get('/api/journal', async (req) => listJournal(400, z.object({ kind: TOKEN.optional() }).parse(req.query).kind));
  app.get('/api/calendar', async (req) => calendar(z.object({ month: MONTH.default(new Date().toISOString().slice(0, 7)) }).parse(req.query ?? {}).month));
  app.post('/api/calendar/tz', async (req) => { const { offsetMin } = z.object({ offsetMin: z.number().int().min(-720).max(840) }).parse(req.body); setSetting('calendarTzOffsetMin', offsetMin); return { ok: true }; });

  // ── strategy lab ──
  app.get('/api/lab', async () => ({ strategies: lab.listStrategies(), backtests: lab.listBacktests(30), universe: lab._universeSymbols() }));
  app.post('/api/lab/backtest', async (req) => { const b = z.object({ strategyId: z.string().min(1).max(60), symbol: z.string().min(1).max(20).regex(/^[A-Za-z0-9]+$/), bars: z.number().int().min(500).max(8000).optional() }).parse(req.body); limit(req, 'backtest', 'backtests'); return lab.runBacktest('owner', b.strategyId, b.symbol.toUpperCase(), b.bars); });
  app.get('/api/lab/strategy/:id/qualification', async (req, reply) => {
    const id = z.object({ id: z.string().min(1).max(60) }).parse(req.params).id;
    return lab.listStrategies().some((s: { id: string }) => s.id === id) ? lab.strategyQualification(id) : reply.code(404).send({ error: 'unknown strategy' });
  });
  app.post('/api/lab/strategy/:id/status', async (req) => {
    const id = idOf(req);
    const b = z.object({ status: z.enum(['RESEARCH', 'BACKTESTED', 'PAPER', 'LIVE_CANDIDATE', 'SUSPENDED', 'RETIRED']), note: z.string().max(300).optional(), password: PW.optional() }).strict().parse(req.body);
    const current = get<{ status: lab.StrategyStatus }>('SELECT status FROM strategies WHERE id=?', id);
    if (b.status === 'LIVE_CANDIDATE' || (b.status === 'PAPER' && (current?.status !== 'PAPER' || getSetting<string[]>('suspendedStrategies', []).includes(id)))) stepUp(req, b);
    lab.setStrategyStatus('owner', id, b.status, b.note); return { ok: true };
  });

  // ── news / whales ──
  app.get('/api/news', async () => ({ items: recentNews(300), asOf: getSetting('newsAt', null), license: 'Google News RSS — personal, non-commercial use only.' }));
  app.post('/api/news/refresh', async (req) => { limit(req, 'news', 'news refresh'); const n = await refreshNews(); setSetting('newsAt', Date.now()); return { added: n }; });
  app.get('/api/whales', async () => ({ prints: recentPrints(300), thresholds: market.universe.slice(0, 12).map((id) => ({ symbol: market.instruments.get(id)?.symbol, threshold: printThreshold(market.tickers.get(id)?.quoteVolume ?? 0) })), walletTracking: 'PENDING_CREDENTIALS: wallet-level whale tracking and copy trading require an on-chain provider.' }));

  // ── wallet ──
  app.get('/api/wallet', async () => ({ networks: wallet.NETWORKS, addresses: wallet.listAddresses(), withdrawals: wallet.listWithdrawals(), frozen: wallet.withdrawalFrozen(), custody: 'READ-ONLY build: no keys, no signer. Seed phrases are never requested.' }));
  app.post('/api/wallet/validate', async (req) => { const b = z.object({ network: z.string().max(40), address: z.string().max(120) }).parse(req.body); return wallet.validateAddress(b.network, b.address); });
  app.post('/api/wallet/address', async (req) => { const b = z.object({ label: z.string().min(1).max(60), network: z.string().max(40), address: z.string().max(120), memo: z.string().max(100).optional() }).parse(req.body); return wallet.addAddress('owner', b.label, b.network, b.address, b.memo); });
  app.post('/api/wallet/address/:id/verify', async (req) => { stepUp(req, STEP_UP_BODY.parse(req.body ?? {})); wallet.verifyAddress('owner', idOf(req)); return { ok: true }; });
  app.delete('/api/wallet/address/:id', async (req) => { wallet.removeAddress('owner', idOf(req)); return { ok: true }; });
  app.post('/api/wallet/withdraw/preview', async (req) => {
    const { password, ...input } = z.object({ network: z.string().max(40), asset: z.string().max(20), amount: z.number().finite(), addressId: z.string().max(64), password: PW }).parse(req.body);
    stepUp(req, { password }); return wallet.previewWithdrawal('owner', input); // the passphrase never reaches the audit log
  });
  app.post('/api/wallet/freeze', async (req) => { const b = z.object({ on: z.boolean(), password: PW.optional() }).parse(req.body); if (!b.on) stepUp(req, b); wallet.setWithdrawalFreeze('owner', b.on); return { frozen: b.on }; });

  // ── connections / notifications / settings / QA ──
  app.get('/api/connections', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    const sources = providers();
    return { providers: sources, latency: latencyReport(), usage: {
      ...providerUsageSnapshot(sources.map(source => source.id)), anthropicDailyBudget: anthropicBudgetView(),
    } };
  });

  // ── Phase 1 workspaces ──
  app.get('/api/qhef', async () => qhefReport());
  app.get('/api/security', async (req) => securityOverview(tokenOf(req)));
  app.post('/api/security/sessions/revoke-others', async (req) => { stepUp(req, STEP_UP_BODY.parse(req.body ?? {})); return revokeOtherSessions(tokenOf(req)); });
  app.get('/api/discover', async (req) => discover(z.object({ minVolume: z.coerce.number().min(0).default(1e6) }).parse(req.query ?? {}).minVolume));
  const histFilter = (q: any): HistoryFilter => z.object({ from: z.coerce.number().int().positive().optional(), to: z.coerce.number().int().positive().optional(),
    instrument: z.string().max(20).regex(/^[A-Za-z0-9]*$/).optional(), status: z.enum(['NEW', 'FILLED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'ACTIVE', 'PENDING_APPROVAL']).optional(),
    purpose: z.enum(['ENTRY', 'EXIT', 'PROTECTIVE_STOP']).optional() }).parse(q);
  app.get('/api/history', async (req) => tradingHistory(histFilter(req.query)));
  app.get('/api/history.csv', async (req, reply) => {
    const { kind, ...rest } = z.object({ kind: TOKEN.optional() }).passthrough().parse(req.query ?? {}); const q = { kind }; const h = tradingHistory(histFilter(rest));
    const csv = q.kind === 'trades'
      ? toCsv(h.trades, ['id', 'instrument', 'strategy', 'opened_at', 'closed_at', 'entry_price', 'exit_price', 'realized_pnl', 'fees', 'exit_reason', 'planned_risk'])
      : toCsv(h.orders, ['id', 'client_order_id', 'created_at', 'instrument', 'side', 'type', 'purpose', 'qty', 'filled_qty', 'avg_price', 'fees', 'status', 'reject_reason']);
    reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="mia-${q.kind === 'trades' ? 'trades' : 'orders'}-paper.csv"`);
    return csv;
  });
  app.get('/api/copy', async () => {
    const evm = provider('evm_rpc'); const sol = provider('solana_rpc');
    return { status: 'BLOCKED', trackedWallets: [], copyRules: [],
      requirements: [
        { name: 'EVM RPC + explorer (wallet discovery, transfers, ranking)', providerId: 'evm_rpc', status: evm?.status ?? 'PENDING_CREDENTIALS' },
        { name: 'Solana RPC (wallet activity and transaction history)', providerId: 'solana_rpc', status: sol?.status ?? 'PENDING_CREDENTIALS' },
      ],
      pipeline: ['Discover candidate whale wallets from on-chain transfers', 'Rank by verified, cost-adjusted historical performance (Part 4.3)', 'Detect a new trade by a followed wallet',
        'Treat it as a candidate: asset safety → 100-worker QCI → decision engine → deterministic risk gate', 'Paper-execute only within your limits; never mirror size blindly'],
      note: 'No wallet data is simulated. Copy trading activates only after an on-chain provider is connected and the feature is tested.' };
  });
  app.get('/api/latency', async () => latencyReport());
  // Owner-session + CSRF are enforced by the existing route-aware onRequest hook.
  // Deliberately NOT a bearer-token endpoint: MIA uses secure owner session cookies.
  app.get('/api/telemetry/latency', async () => latencyTelemetrySnapshot());
  app.post('/api/telemetry/latency/reset', async () => {
    resetLatency(); resetLoopDelay();
    audit('owner', 'telemetry.latency.reset');
    return { reset: true };
  });
  app.get('/api/notifications', async () => listNotifications(300));
  app.post('/api/notifications/read', async (req) => { const { id } = z.object({ id: z.string().min(1).max(64).optional() }).parse(req.body ?? {}); markRead(id); return { ok: true }; });
  app.post('/api/notifications/test', async () => ({ id: notify('INFO', 'Test notification', 'Delivery check from Settings', 'settings') }));
  const joeModelAvailable = () => anthropicConfigured() && anthropicBudgetView().state === 'AVAILABLE';
  app.get('/api/settings', async () => ({ notifyPrefs: getSetting('notifyPrefs', { telegramMinSeverity: 'WARNING', quietHoursUtc: null }), calendarTzOffsetMin: getSetting('calendarTzOffsetMin', 0), joe: { model: config.joeModel, llm: joeModelAvailable(), tools: JOE_TOOL_NAMES }, telegram: { configured: !!config.telegramBotToken } }));
  app.post('/api/settings/notify', async (req) => { const b = z.object({ telegramMinSeverity: z.enum(['INFO', 'WARNING', 'CRITICAL']), quietHoursUtc: z.tuple([z.number().int().min(0).max(23), z.number().int().min(0).max(23)]).nullable() }).parse(req.body); setSetting('notifyPrefs', b); return { ok: true }; });
  /** Read-only parity witness. Uses existing mode, policy and G01–G14 sources; NEVER authorizes a trade. */
  app.get('/api/trading/parity', async () => {
    const control = getControl();
    const acceptedPolicy = !!currentPolicy();
    const release = releaseGates();
    return {
      readOnly: true,
      canonical: { market: 'server/src/market/fabric.ts', decision: 'server/src/decision/engine.ts',
        risk: 'server/src/risk/gate.ts', mode: 'server/src/core/mode.ts',
        paperOms: 'server/src/exec/oms.ts', release: 'server/src/qa/gates.ts' },
      demo: { environment: 'DEMO', mode: 'PAPER', account: PAPER_ACCOUNT,
        simulationOnly: true, botRunning: botStatus.running, policyAccepted: acceptedPolicy,
        entryPermittedByControl: control.mode === 'PAPER' && !control.emergency &&
          !control.pausedNewOrders && acceptedPolicy },
      live: { environment: 'LIVE', mode: 'BOUNDED_LIVE', account: null,
        canPlaceRealOrders: false, releaseEligible: release.liveAllowed,
        unmetGates: release.gates.filter((g) => g.status !== 'PASS').map((g) => g.id),
        reason: 'Certified live adapter, isolated signer, durable reservation and external authorization are not installed in this build.' },
      releaseSummary: release.summary,
    };
  });
  app.get('/api/qa', async () => ({ ...releaseGates(), audit: verifyAuditChain() }));
  app.get('/api/audit', async () => recentAudit(200));

  // ── Trader Joe ──
  app.get('/api/joe', async () => ({ history: chatHistory(100), llm: joeModelAvailable(), model: config.joeModel }));
  app.post('/api/joe', async (req) => { const { message } = z.object({ message: z.string().min(1).max(4000) }).parse(req.body); limit(req, 'joe', 'Trader Joe'); return askJoe(message); });
}
const slim = (r: any) => ({ id: r.id, asset: r.asset, instrumentId: r.instrumentId, strategy: r.strategy, regime: r.regime, decision: r.decision, finalDecision: r.finalDecision, score: r.opportunity.score, consensus: r.consensus, createdAt: r.createdAt, entryCondition: r.entryCondition, invalidation: r.invalidation, stopLoss: r.stopLoss, takeProfit: r.takeProfit, risk: r.risk ? { decision: r.risk.decision, reasonCodes: r.risk.reasonCodes } : null, missing: r.missingInformation });
const isLoopback = (ip: string) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
