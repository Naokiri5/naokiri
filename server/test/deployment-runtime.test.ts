import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

describe('deployment runtime boundary', () => {
  it.each([
    ['VERCEL', '1'],
    ['VERCEL_REGION', 'iad1'],
    ['AWS_LAMBDA_FUNCTION_NAME', 'mia-test'],
  ])('rejects %s before initializing persistent storage', (name, value) => {
    const root = mkdtempSync(join(tmpdir(), 'mia-runtime-'));
    const dataDir = join(root, 'must-not-be-created');
    try {
      const env = { ...process.env, MIA_OFFLINE: '1', MIA_DATA_DIR: dataDir, [name]: value };
      const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', "await import('./src/config.ts')"], {
        cwd: fileURLToPath(new URL('../', import.meta.url)),
        env, encoding: 'utf8', timeout: 10000,
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('persistent BrainOS runtime');
      expect(existsSync(dataDir)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
