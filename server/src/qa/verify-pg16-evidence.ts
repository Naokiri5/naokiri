import { readFileSync } from 'node:fs';
import { verifyPg16Evidence } from './pg16Evidence.js';

try {
  const [file, ...rest] = process.argv.slice(2);
  if (!file || rest.length) throw new Error('expected a single PostgreSQL Vitest JSON report');
  const result = verifyPg16Evidence(JSON.parse(readFileSync(file, 'utf8')));
  if (!result.ok) throw new Error(result.reason);
  console.log(JSON.stringify(result));
} catch (error) {
  console.error('PostgreSQL 16 evidence rejected:', error instanceof Error ? error.message : 'invalid report');
  process.exitCode = 1;
}
