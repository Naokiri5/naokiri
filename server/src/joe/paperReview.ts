import { all, readOnlySnapshot } from '../db/db.js';
import { explainPaperCounts, isCurrentPaperScope, paperReviewScope, type PaperCounts } from '../providers/openai.js';

type Review = { source: 'OPENAI' | 'LOCAL' | 'CACHE'; reply: string; asOf: number | null };
type Row = { decision: string; risk_decision: string | null; created_at: number };
const local = (reply: string, asOf: number | null = null): Review => ({ source: 'LOCAL', reply, asOf });

export function paperReviewAvailable() {
  try { return paperReviewScope() !== null; }
  catch { return false; } // An unavailable control must not take down ordinary Joe chat.
}

function sample() {
  const scope = paperReviewScope();
  if (!scope) return null;
  const now = Date.now();
  // Use the indexed decision columns only, after the last control change and within 24 hours.
  const rows = all<Row>(`SELECT decision, risk_decision, created_at FROM decisions
    WHERE created_at > ? ORDER BY created_at DESC, rowid DESC LIMIT 20`, Math.max(scope.since, now - 86_400_000));
  if (!rows.length) return null;
  const counts: PaperCounts = { paperTrade: 0, rejected: 0, waiting: 0, monitoring: 0, insufficientData: 0,
    ownerReview: 0, riskDenied: 0, riskReview: 0, riskAllowed: 0 };
  for (const row of rows) {
    if (!Number.isSafeInteger(row.created_at) || row.created_at > now) return null;
    switch (row.decision) {
      case 'PAPER_TRADE': counts.paperTrade++; break;
      case 'REJECTED': counts.rejected++; break;
      case 'WAIT_FOR_CONFIRMATION': counts.waiting++; break;
      case 'APPROVED_FOR_MONITORING': counts.monitoring++; break;
      case 'INSUFFICIENT_DATA': counts.insufficientData++; break;
      case 'APPROVED_FOR_USER_CONFIRMATION': counts.ownerReview++; break;
      default: return null;
    }
    switch (row.risk_decision) {
      case 'DENY': counts.riskDenied++; break;
      case 'NEEDS_REVIEW': counts.riskReview++; break;
      case 'ALLOW': counts.riskAllowed++; break;
      case null: break;
      default: return null;
    }
  }
  const facts = `Decisions reviewed · ${rows.length}
${counts.paperTrade} PAPER trade signals, ${counts.rejected} rejected, ${counts.waiting} waiting, ${counts.monitoring} monitoring, ${counts.insufficientData} insufficient data, ${counts.ownerReview} for owner review.
Recorded risk checks · ${counts.riskDenied} denied, ${counts.riskReview} flagged, ${counts.riskAllowed} allowed.
Signals do not confirm fills.`;
  return { scope, counts, facts, asOf: rows[0].created_at };
}

// Keep one successful explanation and at most one outstanding request per server.
// The facts and observation timestamp always come from the current read, never the cache.
let cached: { key: string; text: string; until: number } | undefined;
let pending: { key: string; result: Promise<string> } | undefined;
export async function reviewPaperDecisions(): Promise<Review> {
  const unavailable = local('No eligible PAPER sample. Check the mode and recent decision history.');
  if (!paperReviewAvailable()) return unavailable;
  let evidence;
  try { evidence = readOnlySnapshot(sample); }
  catch { return local('Decision history is unavailable.'); }
  if (!evidence) return unavailable;

  const { scope, counts, facts, asOf } = evidence;
  const key = JSON.stringify([scope, counts]);
  if (cached?.key === key && performance.now() < cached.until)
    return { source: 'CACHE', reply: facts + '\n\n' + cached.text, asOf };
  if (pending && pending.key !== key) return local(facts + ' Another review is in progress.', asOf);
  try {
    if (!pending) {
      const result = explainPaperCounts(counts, scope).finally(() => { pending = undefined; });
      pending = { key, result };
    }
    const text = await pending.result;
    if (!isCurrentPaperScope(scope)) return unavailable;
    cached = { key, text, until: performance.now() + 15 * 60_000 };
    return { source: 'OPENAI', reply: facts + '\n\n' + text, asOf };
  } catch {
    if (!isCurrentPaperScope(scope)) return unavailable;
    return local(facts + ' AI review unavailable. Check the provider and request limits.', asOf);
  }
}
