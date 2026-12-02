import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePg16Manifest, verifyPg16Manifest } from './pg16Evidence.js';

try {
  const [command, directory, sha, ...rest] = process.argv.slice(2);
  if (!directory || !sha || rest.length || !['record', 'verify'].includes(command))
    throw new Error('Usage: verify-pg16-evidence.ts record|verify REPORT_DIR EXPECTED_SHA');
  const raw = readFileSync(join(directory, 'pg16.json'));
  const path = join(directory, 'pg16-manifest.json');
  const manifest: unknown = command === 'record' ? makePg16Manifest(sha, raw) : JSON.parse(readFileSync(path, 'utf8'));
  const result = verifyPg16Manifest(sha, manifest, raw);
  if (!result.ok) throw new Error(result.reason);
  // Fail closed rather than replacing an existing receipt. Incomplete writes
  // cannot be verified by the reader, even when the report is intact.
  if (command === 'record') writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify(result));
} catch (error) {
  console.error('PostgreSQL 16 evidence rejected:', error instanceof Error ? error.message : 'invalid report');
  process.exitCode = 1;
}
