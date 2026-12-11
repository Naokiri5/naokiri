import { describe, expect, it } from 'vitest';
import { auditRecord } from '../src/core/audit.js';
import { payloadHash } from '../src/fabric/contracts.js';
import type { verifyPaperSoakSnapshot } from '../src/qa/paperSoakSnapshot.js';
import {
  evaluatePaperSoak, PAPER_SOAK_ACTION, PAPER_SOAK_ACTOR, PAPER_SOAK_MAX_GAP_MS, PAPER_SOAK_MS,
  type PaperSoakAuditRow, type PaperSoakObservation,
} from '../src/qa/paperSoakEvidence.js';
import { evaluateSmcResearchSoak, SMC_RESEARCH_WINDOW_MS } from '../src/qa/smcSoakEvidence.js';

const START = Date.UTC(2026, 0, 1);
const REVISION = 'a'.repeat(40);
const INTERVAL = 30 * 60_000;
const END = START + SMC_RESEARCH_WINDOW_MS;

const samples = (duration = SMC_RESEARCH_WINDOW_MS) =>
  Array.from({ length: duration / INTERVAL + 1 }, (_, i) => {
    const ts = START + i * INTERVAL;
    const detail: PaperSoakObservation = {
      revision: REVISION, sessionVersion: 1, sessionStartedAt: START,
      mandateExpiresAt: START + PAPER_SOAK_MS + 86_400_000,
      leaseEpoch: 1, integrityCheckedAt: ts, protectionAttempt: i + 1,
      protectionFinishedAt: ts, protectionMaxAgeMs: 45_000, healthy: true,
    };
    return { ts, detail };
  });

function chain(input = samples()): PaperSoakAuditRow[] {
  let previous: string | null = null;
  return input.map(({ ts, detail }, i) => {
    const record = auditRecord(previous, ts, PAPER_SOAK_ACTOR, PAPER_SOAK_ACTION, detail);
    previous = record.hash;
    return { id: i + 1, ...record };
  });
}
// The canonical observation verifier is real; the staged snapshot fields are
// synthetic inputs for this pure projection test, not deployed-runtime evidence.
type Snapshot = ReturnType<typeof verifyPaperSoakSnapshot>;
function snapshotReceipt(rows: readonly PaperSoakAuditRow[], now = END,
  revision = REVISION, sessionVersion = 1): Snapshot {
  const sample = evaluatePaperSoak(rows, revision, sessionVersion, now);
  const body = {
    ...sample,
    snapshotSha256: 'b'.repeat(64),
    mandateMatched: 'samples' in sample,
    ownerAuthorizationMatched: 'samples' in sample,
    controlHistoryIntact: 'samples' in sample,
    recordedLeaseMatched: 'samples' in sample,
    sessionHistoryIntact: 'samples' in sample,
    closedTradeEvidence: null,
    snapshotIntegrity: { ledgerReconciled: true, unitsMissing: 0, unitsDivergence: 0,
      mismatchedClosedPositions: 0, orphanPrincipalEntries: 0, fillMismatchCount: 0,
      unresolvedOrders: 0, missingProtection: 0, ok: true },
    paperControl: true,
    failureReasons: sample.observationWindowComplete ? [] : [sample.reason],
    evidenceAccepted: sample.observationWindowComplete,
    decisionReplay: 'NOT_CERTIFIED', fullRunLatency: 'NOT_CERTIFIED', externalFaultDrills: 'NOT_CERTIFIED',
  };
  return { ...body, manifestSha256: payloadHash(body) };
}
const evaluate = (rows: readonly PaperSoakAuditRow[], now = END) =>
  evaluateSmcResearchSoak(snapshotReceipt(rows, now), now);

describe('SMC preliminary research soak diagnostics', () => {
  it('recognizes the 72-hour sampled observation window without substituting it for the 14-day canonical soak', () => {
    const rows = chain();
    expect(evaluate(rows)).toMatchObject({
      scope: 'PAPER', baselineMarket: 'BINANCE_SPOT', qualification: 'NEEDS_EVIDENCE',
      baselineObservation: { status: 'SAMPLED', elapsedMs: SMC_RESEARCH_WINDOW_MS, samples: 145 },
      canonicalPaperSoak: { targetWindowMs: 14 * 24 * 60 * 60_000, sampledWindowComplete: false, certified: false },
      smcObservation: null, smcClosedTrades: null, performance: null, shadowUplift: null, singleUseMitigationAudit: null,
      certified: false, financialAuthority: false, liveAllowed: false,
    });
    expect(evaluatePaperSoak(rows, REVISION, 1, END).observationWindowComplete).toBe(false);
    expect(evaluate(rows).evidenceGaps).toContain('SMC_VERIFIED_SETTLEMENT_COHORT_UNAVAILABLE');
  });

  it('does not claim SMC trade evidence or promotion after even a full 14-day sampled window', () => {
    const fullEnd = START + PAPER_SOAK_MS;
    const result = evaluate(chain(samples(PAPER_SOAK_MS)), fullEnd);
    expect(result.canonicalPaperSoak.sampledWindowComplete).toBe(true);
    expect(result).toMatchObject({ qualification: 'NEEDS_EVIDENCE', smcClosedTrades: null, certified: false, liveAllowed: false });
  });

  it('rejects absent, wrong-session, wrong-revision, invalid-clock and future evidence', () => {
    for (const result of [
      evaluate([]),
      evaluate(chain(), NaN),
      evaluate(chain(), Infinity),
      evaluate(chain(), END - 1),
      evaluateSmcResearchSoak(snapshotReceipt(chain(), END, REVISION, 2), END),
      evaluateSmcResearchSoak(snapshotReceipt(chain(), END, 'b'.repeat(40)), END),
    ]) {
      expect(result).toMatchObject({ baselineObservation: { status: 'MISSING_OR_INVALID' }, qualification: 'NEEDS_EVIDENCE',
        performance: null, certified: false, liveAllowed: false });
    }
  });

  it('distinguishes incomplete observations from a stale historical window', () => {
    expect(evaluate(chain(samples(SMC_RESEARCH_WINDOW_MS - INTERVAL))).baselineObservation.status).toBe('INCOMPLETE');
    expect(evaluate(chain(), END + PAPER_SOAK_MAX_GAP_MS + 1).baselineObservation.status).toBe('STALE');
    expect(evaluate(chain(samples(0)), END).baselineObservation.status).toBe('STALE');
  });

  it('rejects changed bytes and duplicate audit IDs', () => {
    const tampered = chain();
    tampered[5].detail = '{}';
    expect(evaluate(tampered).baselineObservation.status).toBe('MISSING_OR_INVALID');
    const duplicated = chain();
    duplicated[5].id = duplicated[4].id;
    expect(evaluate(duplicated).baselineObservation.status).toBe('MISSING_OR_INVALID');
  });

  it('rejects an inconsistent staged receipt even if its digest is recomputed', () => {
    const receipt = snapshotReceipt(chain());
    expect(evaluateSmcResearchSoak({ ...receipt, mandateMatched: false }, END).baselineObservation.status)
      .toBe('MISSING_OR_INVALID');
    const { manifestSha256: _digest, ...body } = receipt;
    for (const changed of [ { ...body, mandateMatched: false },
      { ...body, sessionHistoryIntact: false }, { ...body, paperControl: false },
      { ...body, snapshotIntegrity: { ...body.snapshotIntegrity, ok: false } },
    ]) {
      expect(evaluateSmcResearchSoak({ ...changed, manifestSha256: payloadHash(changed) }, END)
        .baselineObservation.status).toBe('MISSING_OR_INVALID');
    }
  });

  it.each([
    ['sampling gap', (s: ReturnType<typeof samples>) => { s.splice(4, 1); }],
    ['duplicate sample', (s: ReturnType<typeof samples>) => { s.splice(4, 0, structuredClone(s[4])); }],
    ['replayed protection attempt', (s: ReturnType<typeof samples>) => { s[4].detail.protectionAttempt = s[3].detail.protectionAttempt; }],
    ['changed fence', (s: ReturnType<typeof samples>) => { s[4].detail.leaseEpoch++; }],
    ['invalid numeric evidence', (s: ReturnType<typeof samples>) => { s[4].detail.integrityCheckedAt = NaN; }],
    ['unhealthy sample', (s: ReturnType<typeof samples>) => { s[4].detail.healthy = false; }],
  ] as const)('rejects %s despite a newly hashed chain', (_name, mutate) => {
    const input = samples();
    mutate(input);
    expect(evaluate(chain(input))).toMatchObject({
      baselineObservation: { status: 'MISSING_OR_INVALID' }, qualification: 'NEEDS_EVIDENCE',
      performance: null, certified: false, liveAllowed: false,
    });
  });
});
