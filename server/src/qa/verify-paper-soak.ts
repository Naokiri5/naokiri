import { PAPER_SOAK_REVISION } from './paperSoakEvidence.js';
import { verifyPaperSoakSnapshot } from './paperSoakSnapshot.js';

try {
  const [directory, revision, version, ...rest] = process.argv.slice(2);
  if (!directory || !revision || !PAPER_SOAK_REVISION.test(revision) || !version || !/^[1-9][0-9]*$/.test(version) ||
      !Number.isSafeInteger(Number(version)) || rest.length)
    throw new Error('Usage: verify-paper-soak.ts STAGED_RESTORE_DIR REVISION SESSION_VERSION');
  const result = verifyPaperSoakSnapshot(directory, revision, Number(version));
  console.log(JSON.stringify(result));
  if (!result.evidenceAccepted) process.exitCode = 1;
} catch {
  console.error('PAPER soak evidence rejected: expected an isolated verified staged restore with matching persisted owner mandate, revision and session version');
  process.exitCode = 1;
}
