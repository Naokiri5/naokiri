import { BRAINOS_SESSION_ID } from '../ops/sessionContract.js';
import { completeMandate } from '../ops/tradingMandateContract.js';
import { openVerifiedStagedSnapshot } from '../ops/migrationInventory.js';
import { evaluatePaperSoak, PAPER_SOAK_REVISION, type PaperSoakAuditRow } from './paperSoakEvidence.js';

try {
  const [directory, revision, version, ...rest] = process.argv.slice(2);
  if (!directory || !revision || !PAPER_SOAK_REVISION.test(revision) || !version || !/^[1-9][0-9]*$/.test(version) ||
      !Number.isSafeInteger(Number(version)) || rest.length)
    throw new Error('Usage: verify-paper-soak.ts STAGED_RESTORE_DIR REVISION SESSION_VERSION');
  const { db, marker, checkSnapshot } = openVerifiedStagedSnapshot(directory);
  try {
    const rows = db.prepare('SELECT id,ts,actor,action,detail,prev_hash,hash FROM audit_log ORDER BY id').all() as unknown as PaperSoakAuditRow[];
    const result = evaluatePaperSoak(rows, revision, Number(version));
    if ('samples' in result) {
      const event = db.prepare('SELECT kind,to_state,ts,mandate_json FROM brainos_session_events WHERE session_id=? AND version=?')
        .get(BRAINOS_SESSION_ID, Number(version));
      const mandate = event && typeof event.mandate_json === 'string' ? completeMandate(JSON.parse(event.mandate_json)) : null;
      if (!event || event.kind !== 'OWNER_OPEN_SPOT_PAPER_SESSION' || event.to_state !== 'RUNNING' ||
          event.ts !== result.sessionStartedAt || mandate?.market_scope !== 'BINANCE_SPOT' ||
          mandate.authorized_at !== result.sessionStartedAt || mandate.expires_at !== result.mandateExpiresAt)
        throw new Error('observation does not match the persisted owner mandate');
    }
    checkSnapshot();
    console.log(JSON.stringify({ ...result, snapshotSha256: marker.stagedDatabaseSha256 }));
    if (!result.observationWindowComplete) process.exitCode = 1;
  } finally { db.close(); }
} catch {
  console.error('PAPER soak evidence rejected: expected an isolated verified staged restore with matching persisted owner mandate, revision and session version');
  process.exitCode = 1;
}
