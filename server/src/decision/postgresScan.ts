/**
 * BrainOS G3: the scan loop on PostgreSQL. The same screening as the incumbent loop (market/scanner.ts scanOnce,
 * through its shared steps: paperScanAwaitsSession, scanInstrument, scanKey, screenStrategy, scanCandidate,
 * candleSuperseded, publishScanDecision, finishScan), with every store read and write on PostgreSQL:
 *
 *   - the owner controls, the paper session and the settlement cursor at the start of the scan;
 *   - each due key's stored decision history before the ledger restores it (decision/postgresScanInputs.ts);
 *   - the skipped-signal records, and each candidate's proposal, consensus and decision (decision/postgresDecision.ts),
 *     with correlated open positions and the settlement cursor read just before the decision.
 *
 * The board, rejection log and recent decisions it publishes are the same in-memory views the incumbent loop fills, so
 * the owner sees one scanner whichever store is authoritative. Not wired to the runtime: no server path constructs it,
 * and ops/financialWriter.ts still refuses PostgreSQL. One scan runs at a time per instance (SCAN_ALREADY_RUNNING), and
 * the decision write refuses a key another scanner already decided (decidePostgres, assertScanKeyOpen). A store fault on
 * one key is logged and that key retried next scan; the rest of the universe is still scanned. Evidence committed before
 * a decision that then fails (proposal snapshot, consensus) stays as an unlinked record; the retry writes new ones.
 */
import { setImmediate as nextTurn } from 'node:timers/promises';
import { config } from '../config.js';
import { record } from '../core/latency.js';
import { STRATEGIES } from '../lab/strategies.js';
import { ScanLedger } from '../market/scanLedger.js';
import { analysisMarket, candleSuperseded, finishScan, manualCandidate, manualNoSignal, noCandlesRecord, publishManualDecision, type ManualNoSignal, paperScanAwaitsSession, publishScanDecision, rejectLog, scanCandidate,
  scanCandidateFailed, scanInstrument, scanKey, screenStrategy } from '../market/scanner.js';
import { market } from '../market/store.js';
import { readSessionRow } from '../ops/postgresDurableSession.js';
import type { PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import type { PostgresGateHost } from '../risk/postgresGate.js';
import type { DecisionReport } from './engine.js';
import { decidePostgresCandidate, evaluatePostgresCandidate, postgresControl, proposePostgresCandidate, recordPostgresScanOutcome } from './postgresDecision.js';
import { postgresDenialReader, postgresSettlementCursor } from './postgresScanInputs.js';

export interface PostgresScanResult { candidates: number; universe: number; settlementCursor: number }

export class PostgresScanner {
  /** The ledger of keys this scanner has evaluated, restored from this store's decision history after a restart. */
  private readonly ledger = new ScanLedger();
  private running = false;

  constructor(private readonly session: PostgresRehearsalSession, private readonly riskGate: PostgresGateHost) {}

  /** As scanOnce: one pass over the universe; `continueScan` lets due protection run between instruments. */
  async scanOnce(onDecision?: (r: DecisionReport, snapshotId?: string) => void, continueScan?: () => boolean): Promise<PostgresScanResult> {
    if (this.running) throw new Error('SCAN_ALREADY_RUNNING');
    this.running = true;
    try { return await this.scan(onDecision, continueScan); } finally { this.running = false; }
  }

  private async scan(onDecision?: (r: DecisionReport, snapshotId?: string) => void, continueScan?: () => boolean): Promise<PostgresScanResult> {
    const t0 = performance.now();
    const { ctl, sessionRow, settlementCursor } = await this.session.readSnapshot(async query => ({
      ctl: (await postgresControl(query)).control,
      sessionRow: await readSessionRow(query, false),
      settlementCursor: await postgresSettlementCursor(query),
    }));
    const awaitingPaperSession = paperScanAwaitsSession(ctl, config.offline, () => sessionRow);
    let candidates = 0;
    const ledger = this.ledger;
    ledger.beginScan();
    const stopped = () => ({ candidates, universe: market.universe.length, settlementCursor });
    for (const id of market.universe) {
      if (continueScan) {
        await nextTurn();
        if (!continueScan()) return stopped();
      }
      const x = scanInstrument(id);
      if (!x) continue;
      const { inst, f1 } = x;
      if (!f1) {
        try { await recordPostgresScanOutcome(this.session, noCandlesRecord(id)); }
        catch (e) { rejectLog(inst.symbol, 'error', `record: ${String((e as { message?: unknown })?.message ?? e).slice(0, 200)}`); }
        continue;
      }
      for (const s of STRATEGIES) {
        if (ctl.disabledStrategies.includes(s.id)) continue;
        const { key, candleT, sinceTs, expiresAt } = scanKey(id, s, f1.t);
        const meta = { instrumentId: id, strategyId: s.id };
        const observedAt = Date.now();
        let screen: ReturnType<typeof screenStrategy>;
        try {
          // An async store reads the history up front, only when the ledger will consult it at this instant.
          const reader = ledger.historyWanted(key, expiresAt, observedAt, settlementCursor)
            ? await this.session.readSnapshot(query => postgresDenialReader(query, id, s.id, sinceTs)) : refuseHistoryRead;
          ledger.restore(key, meta, sinceTs, expiresAt, observedAt, settlementCursor, reader);
          if (ledger.verdict(key, observedAt, settlementCursor) !== 'EVALUATE') continue;
          screen = screenStrategy(x, s, key, awaitingPaperSession);
          if (screen.kind === 'record') {
            await recordPostgresScanOutcome(this.session, screen.record);
            if (screen.reject) rejectLog(inst.symbol, screen.reject.stage, screen.reject.reason);
            continue;
          }
        } catch (e) { scanCandidateFailed(ledger, key, inst.symbol, s, e); continue; }
        if (screen.kind === 'skip') continue;
        candidates++;
        try {
          const cand = scanCandidate(x, s, screen.signal);
          const { context, consensus } = await proposePostgresCandidate(this.session, { candidate: cand, reason: screen.signal.reasons.join('; ') });
          if (continueScan && !continueScan()) return stopped();
          if (candleSuperseded(id, candleT, expiresAt)) { ledger.markProcessed(key); continue; }
          // The cursor is read on PostgreSQL just before the decision (decidePostgresCandidate), as on SQLite.
          let checkpointCursor: number | null = null;
          const rep = await decidePostgresCandidate(this.session, { context, consensus, riskGate: this.riskGate,
            scanCheckpoint: cursor => { checkpointCursor = cursor; return ledger.checkpoint(key, cursor, expiresAt); } });
          if (checkpointCursor === null) throw new Error('SCAN_CHECKPOINT_UNREAD');
          record('pipeline.candidate_to_decision', Date.now() - cand.createdAt);
          publishScanDecision(x, s, rep, consensus);
          ledger.record(key, meta, rep.risk, checkpointCursor, expiresAt, Date.now());
          onDecision?.(rep, context.memorySnapshotId);
        } catch (e) {
          scanCandidateFailed(ledger, key, inst.symbol, s, e);
        }
      }
    }
    finishScan(ledger, t0, candidates);
    return { candidates, universe: market.universe.length, settlementCursor };
  }
}

/** A key the ledger does not need history for is restored without a read; a read here is a ledger fault. */
const refuseHistoryRead = (): never => { throw new Error('SCAN_LEDGER_UNEXPECTED_READ'); };

/**
 * Manual analysis (POST /api/analyze) on PostgreSQL: the same market reading and strategy choice as analyzeInstrument
 * (market/scanner.ts, through analysisMarket, manualCandidate and manualNoSignal), with the proposal, consensus and
 * MANUAL decision, or the NO_SIGNAL record, written to PostgreSQL. A MANUAL decision is never an automated entry: the
 * entry path refuses it, as it does on SQLite. Not wired to the runtime.
 */
export async function postgresAnalyzeInstrument(session: PostgresRehearsalSession, riskGate: PostgresGateHost, id: string, strategyId?: string): Promise<DecisionReport | ManualNoSignal> {
  const a = await analysisMarket(id);
  const found = manualCandidate(a, strategyId);
  if (found) {
    const { report } = await evaluatePostgresCandidate(session, { candidate: found.cand, reason: found.reason, source: 'MANUAL', riskGate });
    publishManualDecision(report);
    return report;
  }
  const { record: noSignal, result } = manualNoSignal(a, strategyId);
  await recordPostgresScanOutcome(session, noSignal);
  return result;
}
