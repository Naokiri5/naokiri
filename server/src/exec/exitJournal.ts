/**
 * Journal wording for a paper exit and its trade autopsy (Part 20.4), shared by the SQLite OMS and the PostgreSQL
 * rehearsal exit so both stores write the same rows. Pure: no database or network access.
 */
import type { DecisionReport } from '../decision/engine.js';
import type { PositionRow } from '../portfolio/ledger.js';

/** The autopsy's journal row and owner notice for a closed position, shared by the SQLite and PostgreSQL exits. */
export function autopsyRecord(p: Pick<PositionRow, 'instrument' | 'strategy' | 'planned_risk' | 'realized_pnl' | 'exit_reason' |
  'closed_at' | 'opened_at' | 'mfe' | 'mae' | 'fees'>, dec: DecisionReport | null) {
  const r = p.planned_risk > 0 ? p.realized_pnl / p.planned_risk : 0;
  const findings = [
    `Result ${p.realized_pnl >= 0 ? '+' : ''}${p.realized_pnl.toFixed(2)} USDT (${r.toFixed(2)}R vs planned risk $${p.planned_risk.toFixed(2)})`,
    `Exit: ${p.exit_reason}; held ${((p.closed_at! - p.opened_at) / 3600_000).toFixed(1)}h`,
    `Max favorable excursion ${p.mfe.toFixed(2)}R, max adverse ${p.mae.toFixed(2)}R`,
    p.exit_reason === 'STOP' && p.mfe >= 1 ? 'Trade reached ≥1R before stopping out — review trailing rule.' : '',
    p.exit_reason === 'STOP' && r < -1.15 ? 'Loss exceeded 1R: stop slippage/gap beyond conservative buffer.' : '',
    p.exit_reason === 'TIME' ? 'Thesis did not develop within its validated horizon (time stop).' : '',
    `Fees paid $${p.fees.toFixed(2)}`,
    dec ? `Entry decision: score ${dec.opportunity.score}, QCI ${dec.consensus.state} (support ${dec.consensus.support}, opposition ${dec.consensus.opposition}), regime ${dec.regime}` : 'decision record unavailable',
    'Single outcomes do not change strategy parameters (Part 26.3 #21).',
  ].filter(Boolean);
  const asset = p.instrument.split(':')[2];
  return {
    summary: `${asset} ${p.strategy}: ${r.toFixed(2)}R (${p.exit_reason})`, detail: { findings, r },
    notice: { level: (p.realized_pnl >= 0 ? 'INFO' : 'WARNING') as 'INFO' | 'WARNING', title: `Paper position closed: ${asset}`, body: findings[0] },
  };
}

/** The EXIT journal summary, shared by the SQLite and PostgreSQL exits. */
export function exitJournalSummary(instrument: string, qty: number, price: number, reason: string, pnl: number, basis: string) {
  return `SELL ${qty} ${instrument.split(':')[2]} @ ${price.toPrecision(6)} — ${reason}, PnL ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}${basis === 'BOOK' ? '' : ` [${basis}]`}`;
}
