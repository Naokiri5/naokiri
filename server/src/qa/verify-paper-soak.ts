import { PAPER_SOAK_REVISION } from './paperSoakEvidence.js';
import { verifyPaperSoakSnapshot } from './paperSoakSnapshot.js';
import { evaluateSmcResearchSoak } from './smcSoakEvidence.js';

try {
  const [directory, revision, version, ...rest] = process.argv.slice(2);
  if (!directory || !revision || !PAPER_SOAK_REVISION.test(revision) || !version || !/^[1-9][0-9]*$/.test(version) ||
      !Number.isSafeInteger(Number(version)) ||
      (rest.length !== 0 && !(rest.length === 1 && rest[0] === '--smc-research')))
    throw new Error('Usage: verify-paper-soak.ts STAGED_RESTORE_DIR REVISION SESSION_VERSION [--smc-research]');
  const now = Date.now();
  const result = verifyPaperSoakSnapshot(directory, revision, Number(version), now);
  console.log(JSON.stringify(result));
  // Optional diagnostics on stderr: preserve the canonical stdout JSON receipt
  // and exit status. This flag is NOT an SMC qualification or release check.
  if (rest[0] === '--smc-research') {
    try { console.error(JSON.stringify(evaluateSmcResearchSoak(result, now))); }
    catch { console.error('SMC research diagnostics unavailable (no certification or financial authority)'); }
  }
  if (!result.evidenceAccepted) process.exitCode = 1;
} catch {
  console.error('PAPER soak evidence rejected: expected an isolated verified staged restore with matching persisted owner mandate, revision and session version');
  process.exitCode = 1;
}
