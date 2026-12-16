import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { P0_SEEDS } from './p0Evidence.js';
import { verifyEngineeringEvidence } from './engineeringEvidence.js';

try {
  const [p0Dir, pg16Dir, sha, ...extra] = process.argv.slice(2);
  if (!p0Dir || !pg16Dir || !sha || extra.length || !/^[a-f0-9]{40}$/.test(sha))
    throw new Error('Usage: verify-engineering-evidence.ts P0_REPORT_DIR PG16_REPORT_DIR EXPECTED_SHA');
  const evidence = verifyEngineeringEvidence(sha, {
    manifest: JSON.parse(readFileSync(join(p0Dir, 'p0-manifest.json'), 'utf8')),
    reports: P0_SEEDS.map(seed => readFileSync(join(p0Dir, `p0-${seed}.json`), 'utf8')),
  }, {
    manifest: JSON.parse(readFileSync(join(pg16Dir, 'pg16-manifest.json'), 'utf8')),
    report: readFileSync(join(pg16Dir, 'pg16.json')),
  });
  console.log(JSON.stringify(evidence, null, 2));
  if (!evidence.ok) process.exitCode = 1;
} catch {
  // Do not echo report content, input paths or arbitrary parser errors.
  console.error('Engineering evidence rejected: missing, malformed or invalid input; no certification.');
  process.exitCode = 1;
}
