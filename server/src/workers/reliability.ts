/**
 * Worker reliability (performance memory): did each worker's stance agree with the verified outcome of the trades it
 * evaluated? Extends workers/effectiveness.ts, which measures participation only.
 *
 * Source: the QCI evidence packets stored with each consensus record (qci/coordinator.ts) for decisions that became
 * ledger-verified closed trades (ditas/tradeOutcomes.ts). Retention keeps packets for every decision that led to an
 * order (qci/retention.ts), so nothing here needs new storage.
 *
 * Evidence, with one owner-approved effect (26 Nov 2026): a worker version whose SUPPORT win rate is measured as
 * significantly below the base win rate is stored as a support discount for optional predictive workers, which QCI applies.
 * Nothing else changes a worker, a weight, a QCI threshold or a strategy; below the minimum sample a worker is
 * NEEDS_EVIDENCE. Only hash-intact outcome records and votes cast by the worker's current version are counted.
 * Canonical task policy separates policy confirmations from predictive evidence.
 */
import { all, tx, P } from '../db/db.js';
import { setSetting } from '../core/settings.js';
import { assertWriteFence, type LeaseFence } from '../ops/lease.js';
import { SUPPORT_DISCOUNT_KEY, type StoredSupportDiscounts, type SupportDiscount } from '../qci/supportDiscount.js';
import { WORKERS } from './registry.js';
import { wilsonInterval } from '../ditas/evaluation.js';
import { decisionEvidenceDenial } from '../decision/commitment.js';
import type { DecisionReport } from '../decision/engine.js';
import { MIN_OUTCOME_SAMPLE, verifyTradeOutcomes } from '../ditas/tradeOutcomes.js';

interface StoredPacket {
  worker_id: string; worker_version?: string; stance: 'SUPPORT' | 'OPPOSE' | 'ABSTAIN'; dependency_group: string;
  evidence_class?: unknown; veto?: unknown;
}
interface Vote {
  trade: number; workerId: string; workerVersion: string | null; group: string; stance: 'SUPPORT' | 'OPPOSE';
  won: boolean; directional: boolean;
}

type Interval = ReturnType<typeof wilsonInterval>;
const interval = (hits: number, n: number): Interval | null => (n > 0 ? wilsonInterval(hits, n) : null);
const predictiveWorkerIds = new Set(WORKERS.filter(w => w.policy.allowedEvidenceClasses.includes('PREDICTIVE')).map(w => w.id));
const predictiveVote = (vote: Vote) => vote.directional && predictiveWorkerIds.has(vote.workerId);

/** Directional votes on verified closed trades. A stance is "correct" when SUPPORT met a net win or OPPOSE a net loss. */
function verifiedVotes() {
  const rows = all<{ position_id: string; net_pnl: number; opened_at: number; decision_report: string; record: string | null }>(`SELECT t.position_id, t.net_pnl, t.opened_at, d.report AS decision_report, c.record FROM ditas_trade_outcomes t
    JOIN decisions d ON d.id=t.decision_id LEFT JOIN consensus_records c ON c.id=d.consensus_id
    WHERE t.settlement='VERIFIED' ORDER BY t.closed_at, t.position_id`);
  const tampered = new Set(verifyTradeOutcomes().tampered);
  const votes: Vote[] = [];
  let tradesWithPackets = 0, tradesWithoutPackets = 0, wins = 0;
  const workersById = new Map(WORKERS.map(w => [w.id, w]));
  for (const row of rows) {
    if (tampered.has(row.position_id)) continue; // an altered record is never evidence
    // Reuse the canonical proof at original entry time, never today's expiry.
    // Legacy or altered records cannot drive automatic discounts.
    let packets: StoredPacket[] | undefined;
    try {
      const report = P<DecisionReport>(row.decision_report);
      if (!decisionEvidenceDenial(report, row.opened_at) && row.record)
        packets = P<{ packets?: StoredPacket[] }>(row.record).packets;
    } catch { /* untrusted/compacted historical evidence */ }
    const seen = new Set<string>();
    const valid = Array.isArray(packets) && packets.length > 0 && packets.every(p => {
      if (!p || typeof p.worker_id !== 'string' || seen.has(p.worker_id) ||
          typeof p.worker_version !== 'string' || !p.worker_version ||
          !['SUPPORT', 'OPPOSE', 'ABSTAIN'].includes(p.stance) ||
          workersById.get(p.worker_id)?.dependencyGroup !== p.dependency_group) return false;
      seen.add(p.worker_id);
      return true;
    });
    if (!valid || !packets || !Number.isFinite(row.net_pnl)) { tradesWithoutPackets++; continue; }
    const trade = tradesWithPackets++;
    const won = row.net_pnl > 0; if (won) wins++;
    for (const p of packets) {
      if (p.stance === 'ABSTAIN') continue;
      // A legacy packet with no class still needs a current-version predictive
      // worker. Explicit policy statements and safety vetoes are activity only.
      const directional = (p.veto === undefined || p.veto === false) &&
        (p.evidence_class === undefined || p.evidence_class === 'PREDICTIVE');
      votes.push({ trade, workerId: p.worker_id, workerVersion: p.worker_version ?? null,
        group: p.dependency_group, stance: p.stance, won, directional });
    }
  }
  return { votes, tradesWithPackets, tradesWithoutPackets, wins };
}

export function workerReliability() {
  const { votes, tradesWithPackets, tradesWithoutPackets, wins } = verifiedVotes();
  const min = MIN_OUTCOME_SAMPLE;
  const byWorker = new Map<string, Vote[]>();
  const current = new Map(WORKERS.map((w) => [w.id, w.version]));
  // A worker's record belongs to the version that cast it; a new version starts with no history.
  const currentVotes = votes.filter(v => v.workerVersion === current.get(v.workerId));
  for (const v of currentVotes) byWorker.set(v.workerId, [...(byWorker.get(v.workerId) ?? []), v]);
  const baseWinRate = interval(wins, tradesWithPackets);
  const correct = (vs: Pick<Vote, 'stance' | 'won'>[]) => vs.filter((v) => (v.stance === 'SUPPORT') === v.won).length;

  const workers = WORKERS.map((w) => {
    const vs = byWorker.get(w.id) ?? [];
    const supports = vs.filter((v) => v.stance === 'SUPPORT');
    const directional = vs.filter(predictiveVote);
    const directionalSupports = directional.filter(v => v.stance === 'SUPPORT');
    const measured = directional.length >= min;
    const winRateWhenSupporting = measured && directionalSupports.length
      ? interval(directionalSupports.filter(v => v.won).length, directionalSupports.length) : null;
    return {
      id: w.id, name: w.name, domain: w.domain, version: w.version, dependencyGroup: w.dependencyGroup, capability: w.capability,
      role: w.capability === 'PROVIDER_BLOCKED' ? 'PROVIDER_BLOCKED' as const
        : predictiveWorkerIds.has(w.id) ? 'PREDICTIVE_EVIDENCE' as const : 'POLICY_CONFIRMATION' as const,
      status: measured ? 'MEASURED' as const : 'NEEDS_EVIDENCE' as const,
      votes: vs.length, supports: supports.length, opposes: vs.length - supports.length,
      predictiveVotes: directional.length, predictiveSupports: directionalSupports.length,
      stanceAccuracy: measured ? interval(correct(directional), directional.length) : null,
      /** Win rate of trades this worker supported, to compare with the base win rate of all evaluated trades. */
      winRateWhenSupporting,
      /** Its SUPPORT is scored as ABSTAIN by QCI: enough supports, and the win-rate interval lies wholly below the base. */
      supportDiscounted: !w.mandatory && !!(winRateWhenSupporting && baseWinRate &&
        directionalSupports.length >= min && winRateWhenSupporting.upper < baseWinRate.lower),
    };
  });

  // Workers in one dependency group share an upstream input: measure a predictive majority once per trade.
  const directionalVotes = currentVotes.filter(predictiveVote);
  const groups = [...new Set(WORKERS.map((w) => w.dependencyGroup))].map((group) => {
    const members = WORKERS.filter((w) => w.dependencyGroup === group);
    const role = members.some(w => predictiveWorkerIds.has(w.id)) ? 'PREDICTIVE_EVIDENCE' as const
      : members.every(w => w.capability === 'PROVIDER_BLOCKED') ? 'PROVIDER_BLOCKED' as const : 'POLICY_CONFIRMATION' as const;
    const perTrade = new Map<number, Vote[]>();
    for (const v of directionalVotes) if (v.group === group) perTrade.set(v.trade, [...(perTrade.get(v.trade) ?? []), v]);
    const groupVotes: Pick<Vote, 'stance' | 'won'>[] = [];
    for (const vs of perTrade.values()) {
      const support = vs.filter((v) => v.stance === 'SUPPORT').length, oppose = vs.length - support;
      if (support !== oppose) groupVotes.push({ stance: support > oppose ? 'SUPPORT' : 'OPPOSE', won: vs[0].won });
    }
    return { dependencyGroup: group, workers: members.length, domains: [...new Set(members.map((w) => w.domain))], role, votes: groupVotes.length,
      status: groupVotes.length >= min ? 'MEASURED' as const : 'NEEDS_EVIDENCE' as const,
      stanceAccuracy: groupVotes.length >= min ? interval(correct(groupVotes), groupVotes.length) : null };
  });

  return {
    label: 'PAPER' as const, minimumSample: min,
    sample: { verifiedTradesWithEvidence: tradesWithPackets, verifiedTradesWithoutEvidence: tradesWithoutPackets,
      baseWinRate },
    workers, dependencyGroups: groups,
    summary: {
      registered: WORKERS.length,
      measured: workers.filter((w) => w.status === 'MEASURED').length,
      policyConfirmations: workers.filter((w) => w.role === 'POLICY_CONFIRMATION').length,
      providerBlocked: workers.filter((w) => w.role === 'PROVIDER_BLOCKED').length,
    },
    supportDiscountRule: 'Optional predictive SUPPORT is scored as ABSTAIN when at least the minimum sample of supports has a 95% win-rate upper bound below the base win-rate lower bound. Mandatory workers, OPPOSE and vetoes are never discounted.',
    automaticWeightChange: false as const, tradingAuthority: false as const,
    limitations: [
      'Only intact committed decision packets at original entry time count; legacy or ambiguous records are excluded.',
      'Only trades that were executed are evaluated, so every vote comes from decisions QCI allowed; accuracy on rejected opportunities is not measured.',
      'Predictive stances are scored against the net long-only paper result after costs. Worker activity counts also include policy confirmations and safety vetoes.',
      'Workers in one dependency group share an input and are not independent confirmations; compare groups, not worker counts.',
    ],
  };
}

/** Background lane: store the measured support discounts QCI reads, under the engine write fence. */
export function refreshSupportDiscounts(nowTs = Date.now(), fence?: LeaseFence): StoredSupportDiscounts {
  const r = workerReliability();
  const workers: SupportDiscount[] = r.workers.filter((w) => w.supportDiscounted).map((w) => ({
    workerId: w.id, workerVersion: w.version, supports: w.predictiveSupports,
    winRateUpper: w.winRateWhenSupporting!.upper, baseWinRateLower: r.sample.baseWinRate!.lower }));
  const stored = { computedAt: nowTs, workers };
  tx(() => { assertWriteFence(fence); setSetting(SUPPORT_DISCOUNT_KEY, stored); });
  return stored;
}
