/**
 * PostgreSQL rehearsal reader for the evidence integrity guard (BrainOS G2). Reads the same facts as the incumbent
 * (both settings, MISMATCH outcomes, unlinked closed positions, and the stored outcome rows of every finding candidate)
 * and rebuilds each outcome row with the incumbent field types, so a re-hash reaches the same content hash and the
 * shared verdict (evidenceIntegrityFrom) the same findings. Not wired into any runtime path.
 */
import { validatedSettingFrom } from '../core/settings.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { postgresInteger } from '../ops/postgresRehearsalSession.js';
import { PAPER_ACCOUNT } from '../portfolio/accountIdentity.js';
import { ACK_KEY, evidenceIntegrityFrom, evidenceIntegrityQueries, HASH_CHECK_KEY, isAcknowledgements, isHashCheck, LINK_GRACE_MS,
  type EvidenceIntegrity, type OutcomeRow } from './evidenceIntegrity.js';

const Q = evidenceIntegrityQueries('postgres');
const OUTCOME_PROJECTION = `position_id, decision_id, strategy, strategy_version, instrument, decision_event_id,
  opened_at::text AS opened_at, closed_at::text AS closed_at, linked_at::text AS linked_at, settlement, net_pnl, net_r, payload, hash`;

const text = (v: unknown) => { if (typeof v !== 'string') throw new Error('OUTCOME_ROW_INVALID'); return v; };
const nullableText = (v: unknown) => (v === null ? null : text(v));
const real = (v: unknown) => { if (typeof v !== 'number') throw new Error('OUTCOME_ROW_INVALID'); return v; };

function outcomeRow(r: Record<string, unknown>): OutcomeRow {
  return {
    position_id: text(r.position_id), decision_id: nullableText(r.decision_id), strategy: text(r.strategy),
    strategy_version: nullableText(r.strategy_version), instrument: text(r.instrument), decision_event_id: nullableText(r.decision_event_id),
    opened_at: postgresInteger(r.opened_at), closed_at: postgresInteger(r.closed_at), linked_at: postgresInteger(r.linked_at),
    settlement: text(r.settlement), net_pnl: real(r.net_pnl), net_r: r.net_r === null ? null : real(r.net_r), payload: text(r.payload), hash: text(r.hash),
  };
}

export async function postgresEvidenceIntegrity(query: PgQuery, nowTs: number): Promise<EvidenceIntegrity> {
  const setting = async (key: string) => (await query(Q.setting, [key]))[0] as { value: unknown } | undefined;
  const acks = validatedSettingFrom(await setting(ACK_KEY), isAcknowledgements);
  const check = validatedSettingFrom(await setting(HASH_CHECK_KEY), isHashCheck);
  const mismatchedIds = (await query(Q.mismatched)).map(r => text(r.position_id));
  const unlinked = (await query(Q.unlinked, [PAPER_ACCOUNT, nowTs - LINK_GRACE_MS])).map(r => text(r.id));
  const outcomes = new Map<string, OutcomeRow>();
  const ids = [...new Set([...mismatchedIds, ...(check.value?.tampered ?? [])])];
  if (ids.length) {
    for (const r of await query(`SELECT ${OUTCOME_PROJECTION} FROM ditas_trade_outcomes WHERE position_id = ANY($1::text[])`, [ids]))
      outcomes.set(text(r.position_id), outcomeRow(r));
  }
  return evidenceIntegrityFrom({ acks, check, mismatchedIds, unlinked, outcomes }, nowTs);
}
