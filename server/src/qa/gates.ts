import { readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { config, REPO_ROOT } from '../config.js';
import { all, get, getDb, readSnapshot } from '../db/db.js';
import { currentPolicy } from '../risk/policy.js';
import { verifyAuditChain } from '../core/audit.js';
import { WORKERS } from '../workers/registry.js';
import { fillEvidenceMismatches, reconcile } from '../portfolio/calendar.js';
import { unreconciledPaperOrders } from '../exec/recovery.js';
import { PAPER_ACCOUNT } from '../portfolio/ledger.js';

/** Part 12.7 release gates. Evidence-driven; manual gates can only be satisfied by humans outside this app. */
export interface Gate { id: string; name: string; status: 'PASS' | 'FAIL' | 'PENDING' | 'NOT_CERTIFIED' | 'NOT_IMPLEMENTED'; evidence: string }
export interface TestRef { file: string; fullName: string }

export const RELEASE_GATE_EVIDENCE_MAX_AGE_MS = 3 * 60_000;
interface ReleaseGateEvidence {
  checkedAt: number;
  passed: number;
  total: number;
  liveAllowed: boolean;
  summary: string;
  unmetGateIds: readonly string[];
}

const releaseEvidence = new WeakMap<ReturnType<typeof getDb>, ReleaseGateEvidence>();

/** Reuses the last canonical evaluation for advisory display without rereading QA or the audit chain. */
export function recentReleaseGateEvidence(at = Date.now()): ReleaseGateEvidence | null {
  const evidence = releaseEvidence.get(getDb());
  if (!evidence || evidence.checkedAt > at || at - evidence.checkedAt > RELEASE_GATE_EVIDENCE_MAX_AGE_MS) return null;
  return evidence;
}

const marketTests: readonly TestRef[] = [
  ...['fresh multi-source data is OK', 'stale quote fails closed', 'cross-venue deviation fails', 'missing instrument fails'].map(title => ({ file: 'server/test/quality.test.ts', fullName: `data quality gate (Part 32.2) ${title}` })),
  { file: 'server/test/live.providers.test.ts', fullName: 'live providers (read-only) fetches real data from every key-free provider' },
  { file: 'server/test/live.providers.test.ts', fullName: 'live paper execution (real order book, simulated fills) enters and exits BTCUSDT against the live Binance book and reconciles' },
];
const workerTests: readonly TestRef[] = [
  { file: 'server/test/qci.test.ts', fullName: 'QCI (Part 29) every applicable worker returns a schema-valid, signed packet' },
];
const joeTests: readonly TestRef[] = [
  { file: 'server/test/api.test.ts', fullName: 'HTTP API (auth, permissions, release gate) Trader Joe has no order/limit/mode/withdraw tools and refuses such commands' },
];
/** Exact named regressions required in every shuffled P0 run (Linux CI). */
export const P0_REQUIRED_TESTS: readonly TestRef[] = [
  { file: 'server/test/bounded-tick.test.ts', fullName: 'bounded lane tick re-checks protection right before the scan: a new lease generation or a stale heartbeat stops entries' },
  { file: 'server/test/bounded-tick.test.ts', fullName: 'bounded lane tick reports expired protection at return after a completed background lane' },
  { file: 'server/test/backtest-integrity.test.ts', fullName: 'backtest evidence integrity preserves observed zeros while requesting older pages with the frozen cutoff and prior open time' },
  { file: 'server/test/paper-book-rehearsal.test.ts', fullName: 'rehearses the same fenced PAPER round trip offline against a mocked public depth response' },
  { file: 'server/test/quality.test.ts', fullName: 'data quality gate (Part 32.2) refuses invented source identities and excludes a registered, unrelated market' },
  { file: 'server/test/quality.test.ts', fullName: 'provider circuit entry safety blocks new entries on shared throttling while independent REFLEX settles a protective stop' },
  { file: 'server/test/fabric-contracts.test.ts', fullName: 'canonical JSON and payload hash refuses values JSON cannot represent faithfully' },
  { file: 'server/test/fabric-contracts.test.ts', fullName: 'event envelope validation (fail closed) a state-only topic cannot masquerade as an implemented producer' },
  { file: 'server/test/fabric-contracts.test.ts', fullName: 'durable fill replay boundary requires verified PAPER account, occurrence, order and position provenance' },
  { file: 'server/test/fabric-contracts.test.ts', fullName: 'topic catalog protects declared ownership and consumer routes from mutation in-process' },
  { file: 'server/test/fabric-contracts.test.ts', fullName: 'topic catalog every ACTIVE_BEST_EFFORT topic maps to a bus topic its owner really publishes today' },
  { file: 'server/test/large-prints.test.ts', fullName: 'observed Binance large prints keeps future, expired and malformed source rows out of both the scanner worker and API view' },
  { file: 'server/test/large-prints.test.ts', fullName: 'observed Binance large prints refuses a redirect that could relabel another symbol’s response' },
  { file: 'server/test/large-prints.test.ts', fullName: 'observed Binance large prints exposes the same records to both readers only after receipt and only within their windows' },
  { file: 'server/test/worker-task-policy.test.ts', fullName: 'canonical worker task policies retains 100 canonical roles, exact domain/division/capability counts and no execution authority' },
  { file: 'server/test/worker-task-policy.test.ts', fullName: 'canonical worker task policies freezes metadata and binding trees without breaking evaluator fault injection' },
  { file: 'server/test/worker-task-policy.test.ts', fullName: 'canonical worker task policies separates policy-only and unavailable roles from predictive evidence' },
  { file: 'server/test/worker-task-policy.test.ts', fullName: 'canonical worker task policies binds only exact reviewed SPOT/LONG strategies; blocked spot news remains diagnostic only' },
  { file: 'server/test/worker-task-policy.test.ts', fullName: 'canonical worker task policies uses unambiguous deterministic task identity across context, candidate, worker and version' },
  { file: 'server/test/worker-task-policy.test.ts', fullName: 'canonical worker task policies rejects registry count, identity, capability, authority and budget tampering at boot validation' },
  { file: 'server/test/frozen-worker-context.test.ts', fullName: 'canonical frozen worker observation detaches shared feature, candidate and auxiliary data before freezing the enriched observation' },
  { file: 'server/test/frozen-worker-context.test.ts', fullName: 'canonical frozen worker observation hashes complete allowed observations deterministically and preserves unavailable history' },
  { file: 'server/test/frozen-worker-context.test.ts', fullName: 'canonical frozen worker observation does not authorize a new context-hashed verdict without a persisted pre-QCI snapshot' },
  { file: 'server/test/frozen-worker-context.test.ts', fullName: 'canonical frozen worker observation binds a persisted worker observation to the decision and rejects changed inputs or snapshot bytes' },
  { file: 'server/test/worker-lane-scheduler.test.ts', fullName: 'canonical analytical lane scheduling reserves HOT capacity when WARM work saturates the shared pool' },
  { file: 'server/test/worker-lane-scheduler.test.ts', fullName: 'canonical analytical lane scheduling bounds waiting work and admits HOT despite WARM queue backpressure' },
  { file: 'server/test/qci.test.ts', fullName: 'QCI (Part 29) excludes policy support and requires independent predictive groups and domains' },
  { file: 'server/test/qci.test.ts', fullName: 'QCI (Part 29) rejects opposing mandatory evidence even when a signed worker does not veto' },
  { file: 'server/test/qci.test.ts', fullName: 'QCI (Part 29) does not schedule blocked providers and does not treat quarantine as a smaller quorum' },
  { file: 'server/test/qci.test.ts', fullName: 'QCI (Part 29) deduplicates concurrent identical work and signs the bounded context identity' },
  { file: 'server/test/qci.test.ts', fullName: 'QCI (Part 29) does not refresh source age by finishing queued analysis later than its captured evidence' },
  { file: 'server/test/qci.test.ts', fullName: 'QCI (Part 29) discards a synchronous mandatory evaluator result that completes after its compute budget' },
  ...[
    'reads the frozen snapshot and real coordinator record without changing the receipt',
    'preserves correlated evidence and dissent under packet permutation and future market updates',
    'abstains on duplicate, future, expired, and cross-scope packet evidence',
    'rejects packets dated before their snapshot and malformed v4 metadata',
    'surfaces recorded mandatory failures, stale inputs and a veto with an unknown regime',
    'refuses corrupt or compacted evidence while retaining historical receipt compatibility',
    'serves owner-only perception without changing committed evidence',
    'projects the same scoped perception on the owner decision route without writing evidence',
    'keeps the decision readable with an unavailable or mismatched consensus link',
    'distinguishes absent historical recall from invalid captured memory without recomputing it',
  ].map(title => ({ file: 'server/test/qci-perception.test.ts', fullName: `CORTEX-02 perception ${title}` })),
  ...[
    'uses the captured strategy regimes after the registry changes and the original vote expires',
    'automatically captures a ledger-verified earlier trade before actual scanner QCI and reuses its snapshot for the decision',
    'keeps late-linked and later-closed trades out of captured recall across new scans, market changes, and a real WAL reopen',
  ].map(title => ({ file: 'server/test/cortex-recall-runtime.test.ts', fullName: `CORTEX recall in the canonical PAPER runtime ${title}` })),
  { file: 'server/test/ditas-evidence-chain.test.ts', fullName: 'trade evidence chain leaves legacy strategy attribution unassessed without changing settlement evidence' },
  ...[
    'recalls only linked immutable PAPER evidence without using later market state',
    'excludes outcomes that closed earlier but were linked after the captured cutoff',
    'rejects mismatched cohorts and unavailable target fingerprints without reading live data',
    ...['outcome', 'event', 'snapshot', 'decision', 'predecessor'].map(source => `excludes ${source} corruption instead of promoting its outcome`),
    'checks the PAPER position identity and complete evidence chronology',
    'deduplicates shared snapshots and ranks tied evidence by availability then stable position identity',
    'caps the recent strategy scan before exact-cohort filtering and reports truncation',
    'omits an incomplete close-time boundary group instead of selecting physical rowid winners',
    'bounds source text before fetching oversized outcome, event, decision or snapshot records',
    'stops fetching source payloads at the aggregate byte budget and retains compact unique evidence',
    'validates captured recall scope, digest, chronology, bounds and unique episode identities',
    'propagates database failures instead of recording a clean empty memory',
  ].map(title => ({ file: 'server/test/ditas-recall.test.ts', fullName: `CORTEX-03 outcome recall ${title}` })),
  { file: 'server/test/ops-lease-hardening.test.ts', fullName: 'engine lease hardening (additive to holdEngine) settles protective exits but refuses a late protection heartbeat until a timely pass recovers' },
  { file: 'server/test/ops-readiness.test.ts', fullName: 'readiness probe fails readiness after the start-to-observation protection deadline despite fresh completion' },
  ...[
    'rejects an exact lot floor that would round up when returned as a number',
    'compares minimum notional exactly instead of rounding a below-minimum product up',
    'rejects a non-finite notional even when quantity and reference price are finite',
  ].map(title => ({ file: 'server/test/quantity.test.ts', fullName: `entry quantity normalization ${title}` })),
  ...[
    'requires passing suites and exact assertion identities even when report counters match',
    'binds PostgreSQL rehearsal evidence to the exact revision and raw bytes without certifying LIVE',
    'rejects matching digests of incomplete, malformed or invalid UTF-8 rehearsal reports',
    'records and rechecks a non-authorizing local manifest, rejecting replacement and modified reports',
  ].map(title => ({ file: 'server/test/pg16-evidence.test.ts', fullName: `dedicated PostgreSQL 16 test evidence ${title}` })),
  { file: 'server/test/p0-evidence.test.ts', fullName: 'three-pass P0 evidence contract binds both offline and PostgreSQL evidence to one revision without certifying operation' },
  ...[
    'uses canonical GET paths, checks owner and machine separation, samples signed readiness but never qualifies a deployment',
    'rejects invalid HTTPS origin, secret or expected version/schema before sending any request',
    'rejects stale/contradictory/nonleader/incomplete readiness, HTML and mismatched version or schema',
    'rejects an owner route that accepts the signed watchdog credential or returns an unrelated 401',
    'fails when watchdog auth is absent or signed observation is fresh but protection/integrity SLA is violated',
    'fails closed on forged signed data or transport failure without echoing exception text',
  ].map(title => ({ file: 'server/test/post-deploy-evidence.test.ts', fullName: `non-authorizing post-deploy diagnostic ${title}` })),
  { file: 'server/test/post-deploy-evidence.test.ts', fullName: 'post-deploy diagnostic against canonical Fastify routes observes real protected route denials and signed unhealthy state without mutating an offline fixture' },
  ...[
    'observes exact declared SHA and nine uncacheable 503 responses without authenticating or certifying runtime',
    'rejects a missing/mismatched SHA, stale/cached, contradictory, successful, or non-JSON response',
    'rejects malformed configuration before sending requests',
  ].map(title => ({ file: 'server/test/post-deploy-evidence.test.ts', fullName: `credential-free inert preview observation ${title}` })),
  ...[
    'reports an actual persisted sample without writing state or claiming operating-time or settlement qualification',
    'does not invent progress for disabled recording, no session, a short mandate or missing samples',
    'refuses a mandate that expires exactly at the earliest possible complete observation',
    'distinguishes stale and unhealthy samples from recent healthy observations',
    'denies samples from a different revision, future clock, lost lease or altered persisted JSON bytes',
    'bounds audit tail lookup rather than claiming the old sample is recent or scanning full history',
  ].map(title => ({ file: 'server/test/paper-soak-telemetry.test.ts', fullName: `PAPER soak bounded status telemetry ${title}` })),
  { file: 'server/test/watchdog-incident.test.ts', fullName: 'durable external watchdog incidents routes a scheduled slot only to the internal Durable Object binding' },
  { file: 'server/test/watchdog-incident.test.ts', fullName: 'durable external watchdog incidents deduplicates repeated and reordered schedule deliveries without replacing the incident' },
  { file: 'server/test/watchdog-incident.test.ts', fullName: 'durable external watchdog incidents requires two advancing post-failure checkpoints and resets recovery on failure' },
  { file: 'server/test/watchdog-incident.test.ts', fullName: 'durable external watchdog incidents records signed readiness with a qualification breach as an unresolved incident' },
  { file: 'server/test/watchdog-incident.test.ts', fullName: 'durable external watchdog incidents refuses invalid schedule times and regressing observation clocks without overwriting state' },
  { file: 'server/test/watchdog-incident.test.ts', fullName: 'durable external watchdog incidents opens a monitoring continuity incident after a scheduled or observed gap even when the runtime reports healthy' },
  { file: 'server/test/watchdog-incident.test.ts', fullName: 'durable external watchdog incidents does not certify a signed sample that expires between probe verification and durable recording' },
  { file: 'server/test/qci.test.ts', fullName: 'QCI (Part 29) does not emit a consensus if its durable write is rejected' },
  { file: 'server/test/qci.test.ts', fullName: 'QCI (Part 29) refuses to emit a verdict when a successful synchronous write exceeds the commit budget' },
  { file: 'server/test/qci.test.ts', fullName: 'QCI (Part 29) requires the exact timely receipt for strong consensus and rejects cross-record or expired receipts' },
  { file: 'server/test/binance-depth.test.ts', fullName: 'Binance spot depth ingress quarantines contradictory same-sequence snapshots, including an older request arriving late' },
  { file: 'server/test/binance-depth.test.ts', fullName: 'Binance spot depth ingress renews identical normalized snapshots but invalidates a newer same-sequence contradiction' },
  { file: 'server/test/ditas-trade-outcomes.test.ts', fullName: 'closed-trade learning linker detects offsetting one-unit discrepancies even when the aggregate is unchanged' },
  { file: 'server/test/ditas-trade-outcomes.test.ts', fullName: 'closed-trade learning linker rejects offsetting extra ledger rows even when net cash and kind totals are unchanged' },
  { file: 'server/test/ditas-trade-outcomes.test.ts', fullName: 'closed-trade learning linker detects a record altered after linking' },
  { file: 'server/test/postgres-migration-dryrun.test.ts', fullName: 'PostgreSQL full dry run and transaction certainty fails closed before schema creation if the advisory lock is not acquired' },
  { file: 'server/test/worker-reliability.test.ts', fullName: 'worker reliability from verified outcomes excludes altered consensus packets and duplicate worker votes from automatic reliability evidence' },
  { file: 'server/test/worker-reliability.test.ts', fullName: 'worker reliability from verified outcomes keeps policy and veto observations out of predictive accuracy, dependency majorities and refreshed discounts' },
  { file: 'server/test/ops-readiness.test.ts', fullName: 'readiness probe blocks readiness if the current lease and protection checkpoint lack integrity proof' },
  ...[
    'reads a coherent authorized snapshot without writing to the account or runtime',
    'separates replacement-generation protection from the recovered session and excludes an earlier authorization',
    'expires verified protection at the executable book deadline and rejects a future quote',
  ].map(title => ({ file: 'server/test/paper-spot-session-view.test.ts', fullName: `owner spot PAPER session observation ${title}` })),
  { file: 'server/test/session-preflight.test.ts', fullName: 'Autopilot session preflight authorizes one PAPER session and shows a single reconciled close through the owner API' },
  { file: 'server/test/trade-bars.test.ts', fullName: 'trade-built bars: ordering, lateness and quarantine refuses model candles when a time-final bar still contains provisional trades' },
  { file: 'server/test/committed-decision-evidence.test.ts', fullName: 'durable QCI evidence at canonical OMS boundary rejects an uncommitted report, including offline executions, without new orders or fills' },
  { file: 'server/test/committed-decision-evidence.test.ts', fullName: 'durable QCI evidence at canonical OMS boundary revalidates evidence on approval and does not alter the pending order when unavailable' },
  { file: 'server/test/committed-decision-evidence.test.ts', fullName: 'durable QCI evidence at canonical OMS boundary rejects an altered persisted approval even when the owner reads that same altered report' },
  { file: 'server/test/durable-session.test.ts', fullName: 'durable Binance spot paper authorization blocks online entry without current integrity evidence despite a fresh protection checkpoint' },
  { file: 'server/test/committed-decision-evidence.test.ts', fullName: 'durable QCI evidence at canonical OMS boundary does not require entry evidence to settle an existing protective exit' },
  { file: 'server/test/features.test.ts', fullName: 'FeatureEngine (incremental, Part 33.5) quarantines malformed bars without advancing state and accepts a corrected replay' },
  { file: 'server/test/binance-futures-market-truth.test.ts', fullName: 'USD-M market truth sample orders same-millisecond trades by numeric venue sequence across digit boundaries' },
  { file: 'server/test/runtime-integrity.test.ts', fullName: 'runtime integrity latch requires integrity proof from the exact current lease generation and refreshes immediately after takeover' },

  ...[
    'rejects direct owner-context LIVE activation with no optional gate callback',
    'rejects direct LIVE activation even if the supplied callback incorrectly approves',
    'treats legacy stored LIVE mode as observe and keeps risk-reducing controls available',
  ].map(title => ({ file: 'server/test/mode-live-lock.test.ts', fullName: `canonical mode authority: LIVE remains fail-closed ${title}` })),
  { file: 'server/test/pg16-evidence.test.ts', fullName: 'dedicated PostgreSQL 16 test evidence requires every real PostgreSQL assertion and rejects zero-test or skipped-run success' },
  { file: 'server/test/p0-evidence.test.ts', fullName: 'three-pass P0 evidence contract the promotion script refuses even valid P0 evidence and cannot run arm or rollback hooks' },
  ...[
    'recognizes a complete sampled 14-day window without certifying or enabling LIVE',
    'rejects missing, future, tampered and wrong-session evidence',
    'uses an actual sampled window, not caller-supplied elapsed time',
    'does not accept unknown observation field even with a recomputed audit chain',
    'rejects duplicate JSON keys instead of accepting the last value',
  ].map(title => ({ file: 'server/test/paper-soak.test.ts', fullName: `prospective PAPER soak evidence ${title}` })),
  ...[
    'appends exactly one fenced observation from an actual authorized PAPER session without financial writes',
    'records unhealthy protection rather than fabricating a healthy sample',
    'records an unhealthy observation on the last millisecond inside the mandate',
    'audits a staged encrypted backup without opening or modifying the active database',
    'emits a bit-for-bit reproducible non-authorizing manifest from the same complete synthetic snapshot',
    'rejects final ledger drift and unresolved orders despite a complete sampled window',
    'rejects an open position without matching fill evidence or a canonical protective stop',
    'rejects a mismatched opening mandate and legacy stored LIVE even with a complete audit chain',
    'rejects a persisted opening event without its atomic owner authorization audit',
    'rejects a claimed observation epoch contradicting the persisted session lease epoch',
    'rejects a newer session version without its persisted later transition',
    'rejects same-version mandate drift despite an intact historical owner audit',
    'rejects in-window control changes even when the final PAPER control and sample chain look healthy',
    'never records an offline, unlabeled, or lost-fence sample',
    'rejects a closed or replaced session during the sampled window even when PAPER mode is restored',
    'permits a session transition after the completed historical sample, without certifying LIVE',
    'preserves a completed staged report when the runtime has not drained an expired mandate',
    'counts one session-linked closed lifecycle despite multiple partial exit fills and verifies exact settlement',
    'excludes BUY evidence with a different policy version from the closed-trade cohort',
    'excludes BUY evidence with no policy version from the closed-trade cohort',
    'excludes BUY evidence with an unapproved strategy version from the closed-trade cohort',
    'excludes BUY evidence with no strategy version from the closed-trade cohort',
    'excludes BUY evidence with a mismatched strategy ID from the closed-trade cohort',
    'counts a valid entry with partial and protective sells whose policy or strategy differs from the opening mandate',
    'excludes a closed trade when the stored outcome has a different strategy version',
    'excludes a closed trade when the stored outcome has no strategy version',
    'excludes a closed trade when the rebuilt decision has a different strategy version',
    'excludes a closed trade when the rebuilt decision has no strategy version',
    'excludes a closed trade when the BUY order points to a different decision',
    'does not count duplicate fill evidence toward the closed-trade cohort',
  ].map(title => ({ file: 'server/test/paper-soak.test.ts', fullName: `fenced PAPER soak observation writer ${title}` })),
  { file: 'server/test/decision-mode-parity.test.ts', fullName: 'Canonical decision and risk mode parity (Phase B) recomputes identical decision evidence for ENTER, WAIT and REJECT fixtures without executing orders' },
  { file: 'server/test/latency.test.ts', fullName: 'canonical QHEF latency window classifies missing and over-budget decision p95 without replacing the canonical sampler' },
  { file: 'server/test/historical-replay.test.ts', fullName: 'trade-evidence replay (live/replay parity) replays a compressed tape deterministically through the live bar builder and detector' },
  { file: 'server/test/historical-replay.test.ts', fullName: 'trade-evidence replay (live/replay parity) produces the same bars as feeding the live builder directly' },
  { file: 'server/test/binance-futures-market-truth.test.ts', fullName: 'USD-M market truth sample rejects an unbridgeable or empty depth snapshot and a buffer overflow' },
  { file: 'server/test/binance-futures-market-truth.test.ts', fullName: 'USD-M market truth sample withholds sparse or expired samples and never extrapolates incomplete bars' },
  { file: 'server/test/binance-futures-market-truth.test.ts', fullName: 'USD-M market truth sample rejects overlapping underlying trades even when aggregate IDs are sequential' },
  { file: 'server/test/binance-klines.test.ts', fullName: 'Binance spot kline ingress blocks a closed bar with malformed taker buy volume at canonical ingestion' },
  { file: 'server/test/binance-klines.test.ts', fullName: 'Binance spot kline ingress preserves observed zeros and ingests the following valid closed batch after a missing field' },
  { file: 'server/test/binance-futures-market-truth.test.ts', fullName: 'USD-M market truth sample expires depth by transaction time rather than a later publication timestamp' },
  { file: 'server/test/binance-futures-market-truth.test.ts', fullName: 'USD-M market truth sample rejects a regressing book transaction clock even when publication time advances' },
  { file: 'server/test/crash.oms.test.ts', fullName: 'concurrent processes apply an operation once two strategies share one aggregate paper risk budget across processes' },
  { file: 'server/test/oms.test.ts', fullName: 'Paper OMS lifecycle (Parts 17/20/26/27) counts a pending approval with a fill row as unresolved even when filled_qty is still 0' },
  { file: 'server/test/p0-evidence.test.ts', fullName: 'three-pass P0 evidence contract rejects omission of each canonical offline fault regression independently' },
  ...[
    'does not extend healthy protection beyond the monitor deadline',
    'keeps stalled learning in flight and rejects stale attempt completion after reset',
    'clears prior evidence on a new run, failure or deferral and never grants authority',
  ].map(title => ({ file: 'server/test/brainos71-internal-processes.test.ts', fullName: `BrainOS 7.1 internal processes ${title}` })),
  ...[
    'recursively audits the production cognitive graph with no boundary violations',
    'rejects cognitive HTTP, SQLite and environment access through direct or transitive imports',
    'rejects transitive global environment or loader references outside reviewed literal access',
  ].map(title => ({ file: 'server/test/brainos7-authority.audit.test.ts', fullName: `BrainOS 7 research-only single-authority AST audit ${title}` })),
  { file: 'server/test/security-rules.test.ts', fullName: 'MIA SECURE Omega security rules on the real source tree MIA-SEC-013 holds for server/src' },
  { file: 'server/test/security-rules.test.ts', fullName: 'each rule catches a deliberate violation rejects hidden static SQL mutations in evidence modules without banning SELECTs' },
  ...[
    'rejects replay, tampering, stale or future evidence and unknown fields',
    'extracts exactly one credential pair from the exact signed GET path, with no alias normalization',
    'authenticates a unique HTTPS challenge and separates sampled SLA breaches from readiness',
    'fails unknown on transport or unverified response and recognizes signed unhealthy evidence',
    'releases untrusted response bodies for errors without parsing them',
  ].map(title => ({ file: 'server/test/watchdog-health.test.ts', fullName: `independent watchdog protocol ${title}` })),
  ...[
    'observes only current-generation PAPER evidence without financial or audit writes',
    'requires machine proof on the exact GET route and never grants owner access',
  ].map(title => ({ file: 'server/test/watchdog-health.test.ts', fullName: `canonical watchdog health ${title}` })),
  ...[
    'protects and closes an open PAPER position while REFLECT awaits and then fails',
    'invalidates protection evidence when the same leader acquires a new lease epoch',
    'rejects invalid local heartbeats before dispatching automated orders',
    'settles protective exits when checkpoint completion fails without certifying new exposure',
    'freezes automated exposure while the monitor fails and resumes after a successful pass',
    'closes a protected paper position on schedule while ticker and book refreshes are still pending',
    'keeps checking positions while the scanner waits on deep market data',
    'pauses entries on a historical fill-price discrepancy while protecting a verifiable open position',
    'refuses takeover when an open position has inconsistent fill quantity evidence',
    'does not classify missing closed fills as a historical price discrepancy',
    'requires canonical settled order identity and quantity before a protection-only takeover',
    'refuses takeover for a fill without an owning order',
    'refreshes the runtime latch from real fill evidence without relying on cash drift',
  ].map(title => ({ file: 'server/test/ops-lease-hardening.test.ts', fullName: `engine lease hardening (additive to holdEngine) ${title}` })),
  { file: 'server/test/stream-shutdown.test.ts', fullName: 'owner telemetry streams delivers cognitive invalidations only to an authenticated owner and reads authoritative state' },
  { file: 'server/test/oms.test.ts', fullName: 'Paper OMS lifecycle (Parts 17/20/26/27) freezes new entries at the shutdown boundary but permits existing protective exits' },
  { file: 'server/test/oms.test.ts', fullName: 'Paper OMS lifecycle (Parts 17/20/26/27) detects a mismatched principal debit on an open position even when the ledger units and fees agree' },
  { file: 'server/test/oms-notional-backstop.test.ts', fullName: 'OMS notional backstop checks the independently rounded BUY and FEE debits against exact cash under the write lock' },
  { file: 'server/test/paper-allocation.test.ts', fullName: 'canonical atomic owner PAPER allocation checks cash under the same transaction, writes exact units, and replays only identical intent' },
  { file: 'server/test/trading-mandate.test.ts', fullName: 'mandate enforcement at the paper OMS write boundary blocks new exposure on inconsistent open-position principal without disabling protective exits' },
  { file: 'server/test/oms.test.ts', fullName: 'Paper OMS lifecycle (Parts 17/20/26/27) detects open-position quantity and realized-loss tampering independently of the matching stop' },
  { file: 'server/test/trading-mandate.test.ts', fullName: 'trading mandate entry verdicts floors the owner ceiling and rejects a single excess cash unit' },
  { file: 'server/test/trading-mandate.test.ts', fullName: 'mandate enforcement at the paper OMS write boundary conserves integer cost basis across carry-in partial and final exits' },
  { file: 'server/test/trading-mandate.test.ts', fullName: 'mandate enforcement at the paper OMS write boundary fails closed on inconsistent capital booking timestamps' },
  { file: 'server/test/qci.test.ts', fullName: 'QCI (Part 29) retains dissent within a domain even when its net stance supports entry' },
  { file: 'server/test/qualification.test.ts', fullName: 'strategy qualification verdict returns NOT_QUALIFIED rather than throwing or accepting malformed quantitative evidence' },
  { file: 'server/test/qualification.test.ts', fullName: 'Strategy Lab qualification and PAPER promotion invalidates a cached qualification when the stored result changes without an id or timestamp change' },
  { file: 'server/test/binance-futures-market-truth.test.ts', fullName: 'USD-M market truth sample bridges the snapshot, applies absolute levels and produces exact finalized order-flow bars' },
  { file: 'server/test/binance-futures-market-truth.test.ts', fullName: 'USD-M market truth sample uses separate routed read-only sockets and closes both on lease loss, ignoring late hydration' },
  { file: 'server/test/dual-runtime.test.ts', fullName: 'running dual-intelligence background research publishes a fenced stream observation separately from the closed-candle hypothesis and expires it' },
  { file: 'server/test/ops-readiness.test.ts', fullName: 'readiness probe fails closed on future or malformed protection timestamps and invalid startup grace' },
  ...[
    'rejects a missing, expired or replaced engine lease despite fresh local heartbeats',
    'requires a current-generation completed protection checkpoint without startup grace',
    'reports failed integrity evidence without exposing the stored error details',
    'does not reopen a closed database to answer readiness',
  ].map(title => ({ file: 'server/test/ops-readiness.test.ts', fullName: `readiness probe ${title}` })),
  { file: 'server/test/ops-readiness.test.ts', fullName: 'GET /api/ready is reachable without a session and exposes no secrets or error text' },
  { file: 'server/test/durable-session.test.ts', fullName: 'durable Binance spot paper authorization denies online entries while protection completion is unverified and resumes only after a completed attempt' },
  { file: 'server/test/brainos-paper-flow.test.ts', fullName: 'Atomic PAPER bundle execution through the canonical OMS requires the incumbent engine fence and active mandate for online PAPER bundles' },
  { file: 'server/test/oms.test.ts', fullName: 'Paper OMS lifecycle (Parts 17/20/26/27) denies new exposure immediately when a stop is missing, before an incident is written' },
  { file: 'server/test/oms.test.ts', fullName: 'Paper OMS lifecycle (Parts 17/20/26/27) does not clear an incident using fresh data when the canonical stop identity is corrupt' },
  { file: 'server/test/risk.test.ts', fullName: 'Risk gate (Part 17) clamps prospective loss at the weekly and lifetime drawdown boundaries independently' },
  { file: 'server/test/risk.test.ts', fullName: 'Risk gate (Part 17) refuses entry while another open position lacks fresh executable depth' },
  { file: 'server/test/features.test.ts', fullName: 'FeatureEngine (incremental, Part 33.5) incremental ingestion equals batch ingestion' },
  { file: 'server/test/features.test.ts', fullName: 'FeatureEngine (incremental, Part 33.5) Wilder RSI on a known sequence' },
  { file: 'server/test/trade-bars.test.ts', fullName: 'trade-built bars: ordering, lateness and quarantine quarantines late, duplicate, future-dated and malformed trades without touching published bars' },
  { file: 'server/test/trade-bars.test.ts', fullName: 'trade-built bars: reorgs, gaps and bounds feeds final trade bars into the canonical FeatureEngine without a second indicator engine' },
  { file: 'server/test/qci-support-discount.test.ts', fullName: 'QCI support discount never raises support, never touches the input packets, and keeps OPPOSE and vetoes' },
  { file: 'server/test/direction-forecast.test.ts', fullName: 'DITAS empirical direction forecasts scores each historical target before learning it and compares the same targets to a uniform forecast' },
  { file: 'server/test/cortex-recall-runtime.test.ts', fullName: 'CORTEX recall in the canonical PAPER runtime keeps late ticker receipts out of pre-QCI working memory' },
  ...[
    'registers a local prefix once and scores the independently observed bar using the original event',
    'rejects a changed or future-visible prefix and excludes an elapsed target before building a claim',
    'rolls back both evidence rows if the target expires before the fenced transaction finishes',
  ].map(title => ({ file: 'server/test/ditas-direction-lineage.test.ts', fullName: `CORTEX observed futures input lineage ${title}` })),
  { file: 'server/test/ditas-direction-integrity.test.ts', fullName: 'original DITAS direction claim integrity rechecks the original claim under the settlement fence after awaiting the provider' },
  { file: 'server/test/ditas-evaluation.test.ts', fullName: 'BrainOS intelligence evaluation excludes corrupt, future and unbound outcomes at the minimum, while accepting intact legacy evidence' },
  { file: 'server/test/crash.oms.test.ts', fullName: 'concurrent processes apply an operation once two monitors racing on the same T1 sell it once' },
  { file: 'server/test/crash.oms.test.ts', fullName: 'concurrent processes apply an operation once two entries for one decision fill once; the loser reports DUPLICATE' },
  { file: 'server/test/qci.test.ts', fullName: 'QCI (Part 29) rejects signed stale and future-dated evidence before marking it replayed' },
  { file: 'server/test/runtime-shutdown.test.ts', fullName: 'canonical process shutdown latches once and changes the existing readiness endpoint without claiming liveness failure' },
  ...['SIGTERM', 'SIGINT'].map(signal => ({ file: 'server/test/runtime-shutdown.test.ts', fullName: `real server subprocess lifecycle ${signal} exits normally and preserves committed WAL evidence` })),
  ...[
    'recovers committed canonical WAL state and rolls back an interrupted financial transaction after process death',
    'fences a real suspended leader after another process takes over its expired lease',
    'a real standby process waits for lease expiry after primary SIGKILL',
  ].map(title => ({ file: 'server/test/brainos-wal-audit.test.ts', fullName: `BrainOS canonical WAL audit evidence (Q42/Q48 partial coverage) ${title}` })),
  ...[
    'drains a suspended scanner and ingress before releasing the captured lease',
    'retains the lease when the ingress drain exceeds its deadline',
  ].map(title => ({ file: 'server/test/ops-lease-hardening.test.ts', fullName: `engine lease hardening (additive to holdEngine) ${title}` })),
];

const emergencyTests: readonly TestRef[] = [
  ...P0_REQUIRED_TESTS,
  { file: 'server/test/oms.test.ts', fullName: 'Paper OMS lifecycle (Parts 17/20/26/27) emergency stop: blocks, cancels, verifies protection, does not auto-close' },
  { file: 'server/test/api.test.ts', fullName: 'HTTP API (auth, permissions, release gate) risk-increasing actions require step-up; risk-reducing ones do not' },
];

export const TEST_GATE_REQUIREMENTS = {
  G01: [...marketTests, ...workerTests, ...joeTests, ...emergencyTests, { file: 'server/test/static.test.ts', fullName: 'static UI serving serves index, assets and SPA routes' }],
  G02: marketTests,
  G03: workerTests,
  G04: joeTests,
  G09: emergencyTests,
} satisfies Record<string, readonly TestRef[]>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizedTestPath(path: string) {
  const normalized = posix.normalize(path.replaceAll('\\', '/'));
  if (normalized.startsWith('test/')) return `server/${normalized}`;
  return normalized;
}

// Index one report per synchronous evaluation. Keep all matching rows so duplicates still fail closed.
function indexTestReport(report: unknown) {
  const invalid = (error: string) => ({ ok: false as const, error });
  if (report == null) return invalid('report missing; run `npm run qa -w server` to record evidence');
  if (!isRecord(report)) return invalid('report must be an object');
  if (typeof report.startTime !== 'number' || !Number.isFinite(report.startTime) || report.startTime < 0 || !Number.isFinite(new Date(report.startTime).getTime())) return invalid('startTime must be a finite valid timestamp');

  const counterFields = ['numTotalTests', 'numPassedTests', 'numFailedTests', 'numPendingTests', 'numTodoTests', 'numTotalTestSuites', 'numPassedTestSuites', 'numFailedTestSuites', 'numPendingTestSuites'] as const;
  const counts = {} as Record<(typeof counterFields)[number], number>;
  for (const field of counterFields) {
    const value = report[field];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return invalid(`${field} must be a nonnegative safe integer`);
    counts[field] = value;
  }
  if (counts.numTotalTests !== counts.numPassedTests + counts.numFailedTests + counts.numPendingTests + counts.numTodoTests) return invalid('test counters do not sum to numTotalTests');
  if (counts.numTotalTestSuites !== counts.numPassedTestSuites + counts.numFailedTestSuites + counts.numPendingTestSuites) return invalid('suite counters do not sum to numTotalTestSuites');
  if (!Array.isArray(report.testResults)) return invalid('testResults must be an array');
  if (!counts.numTotalTests || !counts.numTotalTestSuites || !report.testResults.length) return invalid('report must contain nonempty test results and suites');

  const byName = new Map<string, { file: string; status: string }[]>();
  const actual = { passed: 0, failed: 0, pending: 0, todo: 0 };
  const failedSuites: string[] = [];
  for (const [index, suite] of report.testResults.entries()) {
    const location = `testResults[${index}]`;
    if (!isRecord(suite)) return invalid(`${location} must be an object`);
    if (typeof suite.name !== 'string' || !suite.name.trim()) return invalid(`${location}.name must be a nonempty file path`);
    if (!Array.isArray(suite.assertionResults)) return invalid(`${location}.assertionResults must be an array`);
    if (suite.status !== undefined && suite.status !== 'passed' && suite.status !== 'failed') return invalid(`${location}: unknown suite status ${typeof suite.status === 'string' ? suite.status : typeof suite.status}`);
    if (suite.status === 'failed') failedSuites.push(suite.name);
    const file = normalizedTestPath(suite.name);
    for (const [assertionIndex, assertion] of suite.assertionResults.entries()) {
      const assertionLocation = `${location}.assertionResults[${assertionIndex}]`;
      if (!isRecord(assertion)) return invalid(`${assertionLocation} must be an object`);
      if (typeof assertion.fullName !== 'string' || !assertion.fullName.trim()) return invalid(`${assertionLocation}.fullName must be a nonempty string`);
      if (typeof assertion.status !== 'string' || !['passed', 'failed', 'skipped', 'pending', 'todo'].includes(assertion.status)) return invalid(`${suite.name} :: ${assertion.fullName}: unknown assertion status ${typeof assertion.status === 'string' ? assertion.status : typeof assertion.status}`);
      const entry = { file, status: assertion.status };
      const bucket = byName.get(assertion.fullName);
      if (bucket) bucket.push(entry);
      else byName.set(assertion.fullName, [entry]);
      switch (assertion.status) {
        case 'passed': actual.passed++; break;
        case 'failed': actual.failed++; break;
        case 'todo': actual.todo++; break;
        default: actual.pending++; // skipped or pending, validated above
      }
    }
  }

  return { ok: true as const, counts, actual, byName, failedSuites, startTime: report.startTime,
    suiteCount: report.testResults.length, success: report.success };
}

export function evaluateTestEvidence(report: unknown, refs: readonly TestRef[]): Pick<Gate, 'status' | 'evidence'> {
  return evaluateRequiredTests(refs, () => indexTestReport(report));
}

function evaluateRequiredTests(refs: readonly TestRef[], readIndex: () => ReturnType<typeof indexTestReport>): Pick<Gate, 'status' | 'evidence'> {
  const citations = refs.map(ref => `${ref.file} :: ${ref.fullName}`).join('; ');
  const pending = (reason: string): Pick<Gate, 'status' | 'evidence'> => ({ status: 'PENDING', evidence: `${reason}${citations ? `; required assertions: ${citations}` : ''}` });
  if (!refs.length) return pending('no required assertions');
  const checkedFiles = new Set<string>();
  for (const ref of refs) {
    if (checkedFiles.has(ref.file)) continue;
    try {
      if (!statSync(join(REPO_ROOT, ref.file)).isFile()) return pending(`${ref.file} :: ${ref.fullName}: source file missing`);
      checkedFiles.add(ref.file);
    } catch { return pending(`${ref.file} :: ${ref.fullName}: source file missing`); }
  }
  const index = readIndex();
  if (!index.ok) return pending(index.error);
  const { byName, counts, actual, suiteCount, failedSuites, startTime, success } = index;
  const evidence = refs.map(ref => {
    const matches = (byName.get(ref.fullName) ?? []).filter(assertion => (
      assertion.file === ref.file ||
      (posix.isAbsolute(assertion.file) || /^[A-Za-z]:\//.test(assertion.file)) && assertion.file.endsWith(`/${ref.file}`)
    ));
    const reason = !matches.length ? 'assertion missing' : matches.length > 1 ? `duplicate assertion (${matches.length} matches)` : matches[0].status;
    return { passed: matches.length === 1 && matches[0].status === 'passed', detail: `${ref.file} :: ${ref.fullName}: ${reason}` };
  });
  if (evidence.some(item => !item.passed)) return { status: 'PENDING', evidence: evidence.map(item => item.detail).join('; ') };
  if (actual.passed !== counts.numPassedTests || actual.failed !== counts.numFailedTests ||
      actual.pending !== counts.numPendingTests || actual.todo !== counts.numTodoTests) return pending('assertion counts do not match report counters');
  if (counts.numTotalTestSuites < suiteCount) return pending('numTotalTestSuites is smaller than the number of file results');
  if (counts.numFailedTests !== 0) return pending('numFailedTests must be zero (including unrelated tests)');
  if (counts.numFailedTestSuites !== 0) return pending('numFailedTestSuites must be zero (including unrelated suites)');
  if (failedSuites.length) return pending(`failed suite: ${failedSuites.join(', ')}`);
  if (success !== true) return pending('success must be true');
  return { status: 'PASS', evidence: `${counts.numPassedTests}/${counts.numTotalTests} automated tests passed, ${counts.numPendingTests + counts.numTodoTests} skipped/pending/todo (${new Date(startTime).toISOString()}); ${evidence.map(item => item.detail).join('; ')}` };
}

export function releaseGates(report?: unknown) {
  const g: Gate[] = [];
  const resPath = join(config.dataDir, 'qa', 'test-results.json');
  let loadError: string | undefined;
  if (!arguments.length) {
    let json: string | undefined;
    try { json = readFileSync(resPath, 'utf8'); }
    catch (error) { loadError = isRecord(error) && error.code === 'ENOENT' ? `report missing: ${resPath}` : `report unreadable: ${resPath}`; }
    if (json !== undefined) {
      try { report = JSON.parse(json) as unknown; }
      catch { loadError = `report malformed JSON: ${resPath}`; }
    }
  }
  // Never retain assertions across requests or substitute them for live ledger and audit checks.
  let reportIndex: ReturnType<typeof indexTestReport> | undefined;
  const readIndex = () => reportIndex ??= indexTestReport(report);
  const testGate = (id: keyof typeof TEST_GATE_REQUIREMENTS): Pick<Gate, 'status' | 'evidence'> => {
    if (loadError) return { status: 'PENDING', evidence: `${loadError}; run \`npm run qa -w server\` to record evidence; required assertions: ${TEST_GATE_REQUIREMENTS[id].map(ref => `${ref.file} :: ${ref.fullName}`).join('; ')}` };
    return evaluateRequiredTests(TEST_GATE_REQUIREMENTS[id], readIndex);
  };
  const workflows = testGate('G01');
  g.push({ id: 'G01', name: 'Critical frontend & backend workflows pass', ...workflows, status: 'PENDING', evidence: `${workflows.evidence}; browser workflow coverage is not certified by this Vitest report` });
  g.push({ id: 'G02', name: 'Market data sources, timestamps & stale-data handling verified', ...testGate('G02') });
  const workers = testGate('G03');
  g.push({ id: 'G03', name: 'All 100 worker roles tested; health observable', ...workers, status: 'PENDING', evidence: `${workers.evidence}; ${WORKERS.length} workers registered (requires 100); current offline CEX test covers 94 of 100, six on-chain roles and complete health coverage remain unproven` });
  const joe = testGate('G04');
  g.push({ id: 'G04', name: 'Trader Joe factuality & authorization tests', ...joe, status: 'PENDING', evidence: `${joe.evidence}; authorization checks do not certify LLM factuality; human review is required` });
  try {
    // One snapshot for all three checks, so a commit between them cannot produce a mixed verdict.
    const { rec, unresolved, fillGaps } = readSnapshot(() => ({ rec: reconcile(), unresolved: unreconciledPaperOrders(), fillGaps: fillEvidenceMismatches() }));
    g.push({ id: 'G05', name: 'Entries, exits, fills, fees & PnL reconcile',
      status: rec.ok && unresolved === 0 && fillGaps === 0 ? 'PASS' : 'FAIL',
      evidence: `${rec.detail}; ${unresolved} unresolved paper order(s); ${fillGaps} fill/position evidence discrepancies. External venue reconciliation is not certified.` });
  } catch {
    g.push({ id: 'G05', name: 'Entries, exits, fills, fees & PnL reconcile',
      status: 'FAIL', evidence: 'Canonical ledger or order recovery evidence unavailable.' });
  }
  const ac = verifyAuditChain();
  g.push({ id: 'G06', name: 'Audit log integrity', status: ac.ok ? 'PASS' : 'FAIL', evidence: `${ac.entries} hash-chained entries${ac.ok ? ' verified' : `, broken at ${ac.brokenAt}`}` });
  g.push({ id: 'G07', name: 'Wallet permissions & signing isolation security tests', status: 'NOT_IMPLEMENTED', evidence: 'No signer exists in this build (by design). Requires isolated signer + external security test.' });
  g.push({ id: 'G08', name: 'No unresolved critical/high security findings', status: 'NOT_CERTIFIED', evidence: 'Requires independent security review.' });
  g.push({ id: 'G09', name: 'Emergency shutdown & recovery procedures pass', ...testGate('G09') });
  const now = Date.now();
  const paper = get<{ first: number | null; closed: number; held: number; active_days: number }>(`
    WITH paper_positions AS (
      SELECT opened_at, closed_at, status='CLOSED' AND closed_at>=opened_at AND closed_at<=? AS valid_close
      FROM positions WHERE account=? AND opened_at>0 AND opened_at<=?
    )
    SELECT MIN(opened_at) AS first,
      COUNT(CASE WHEN valid_close THEN 1 END) AS closed,
      COUNT(CASE WHEN valid_close AND closed_at-opened_at>=5000 THEN 1 END) AS held,
      COUNT(DISTINCT CASE WHEN valid_close AND closed_at-opened_at>=5000 THEN CAST(closed_at/86400000 AS INTEGER) END) AS active_days
    FROM paper_positions`, now, PAPER_ACCOUNT, now)!;
  const paperHistory = paper.first === null ? 'No recorded paper entries.' :
    `${((now - paper.first) / 86_400_000).toFixed(1)} elapsed days since first recorded paper entry, ${paper.closed} recorded closed paper ${paper.closed === 1 ? 'trade' : 'trades'}.`;
  // Holding duration and spread across UTC days are anti-clustering indicators, not proof that trades are organic.
  // Neither retrospective rows nor test fixtures may certify a prospective, independently supervised soak.
  const paperSpread = `${paper.held} recorded closures held at least 5 seconds across ${paper.active_days} distinct UTC closing ${paper.active_days === 1 ? 'day' : 'days'} (historical only; proposed thresholds ≥50 and ≥15 days).`;
  g.push({ id: 'G10', name: '30-day paper-trading evaluation', status: 'PENDING', evidence: `${paperHistory} ${paperSpread} Prospective supervision has not been verified (requires ≥30 days and ≥50 closed paper trades).` });
  g.push({ id: 'G11', name: 'Risk policy reviewed and accepted by owner', status: currentPolicy() ? 'PASS' : 'PENDING', evidence: currentPolicy() ? `policy v${currentPolicy()!.version}` : 'not accepted' });
  g.push({ id: 'G12', name: 'Live venue adapter + transaction firewall implemented', status: 'NOT_IMPLEMENTED', evidence: 'Deliberately absent until gates G07–G10 pass.' });
  g.push({ id: 'G13', name: 'Independent Release Auditor go/no-go', status: 'NOT_CERTIFIED', evidence: 'Human sign-off required.' });
  g.push({ id: 'G14', name: 'Owner explicit authorization for live execution', status: 'PENDING', evidence: 'Can only be recorded after all other gates pass.' });
  const unmetGateIds = g.filter((gate) => gate.status !== 'PASS').map((gate) => gate.id);
  const passed = g.length - unmetGateIds.length;
  const liveAllowed = unmetGateIds.length === 0;
  const summary = `${passed}/${g.length} gates passed — live execution ${liveAllowed ? 'ELIGIBLE' : 'LOCKED'}`;
  if (!arguments.length) releaseEvidence.set(getDb(), { checkedAt: Date.now(), passed, total: g.length, liveAllowed, summary, unmetGateIds });
  return { gates: g, liveAllowed, summary };
}
export const openDefects = () => all('SELECT * FROM journal WHERE kind=? ORDER BY ts DESC LIMIT 50', 'RISK');
